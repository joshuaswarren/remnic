import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import { InvalidClientMetadataError, TemporarilyUnavailableError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { OAuthClientInformationFullSchema, type OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";
import { defaultTokensPath, log } from "@remnic/core";
import type { ParsedOAuthConfig } from "./oauth.js";

// ── Dynamic client registration (RFC 7591) ──────────────────────────────────

/**
 * Upper bound on dynamically registered clients. `/register` is a public
 * unauthenticated endpoint; without a cap a remote peer could fill the
 * registrations file indefinitely. Operators can free individual slots
 * via DELETE /oauth/clients/:clientId without revoking issued access tokens.
 */
const MAX_DYNAMIC_CLIENTS = 50;

type RegistrationInput = Omit<OAuthClientInformationFull, "client_id"> & { client_id?: string };

/** Keep the original registry format, including public records predating secret support. */
export class DynamicClientRegistry {
  private readonly clients = new Map<string, OAuthClientInformationFull>();
  private readonly registrationsPath: string;
  private readonly redirectUris: readonly string[];
  private writable = true;

  constructor(registrationsPath: string, redirectUris: readonly string[]) {
    this.registrationsPath = registrationsPath;
    this.redirectUris = redirectUris;
    try {
      const stored: unknown = JSON.parse(fs.readFileSync(registrationsPath, "utf8"));
      if (!(stored instanceof Object) || !("clients" in stored) || !Array.isArray(stored.clients)) {
        throw new Error("invalid registrations file");
      }
      for (const entry of stored.clients) {
        const parsed = OAuthClientInformationFullSchema.safeParse(entry);
        if (!parsed.success || !parsed.data.client_id) continue;
        try {
          const client = this.normalize(parsed.data, this.validateRedirects(parsed.data));
          this.clients.set(client.client_id, client);
        } catch (error) {
          // Never turn a malformed confidential record into a public client.
          if (!(error instanceof InvalidClientMetadataError)) throw error;
        }
      }
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
      // Keep the static client available without overwriting unreadable registrations.
      this.writable = false;
      log.warn("OAuth client registry could not be read; dynamic registration disabled until restart");
    }
  }

  private validateRedirects(input: RegistrationInput): string[] {
    const uris = input.redirect_uris;
    if (!Array.isArray(uris) || uris.length === 0 || uris.length > 5) {
      throw new InvalidClientMetadataError("redirect_uris must contain between 1 and 5 URIs");
    }
    for (const uri of uris) {
      if (!URL.canParse(uri)) throw new InvalidClientMetadataError("redirect URI is not a valid URL");
      if (new URL(uri).protocol !== "https:") {
        throw new InvalidClientMetadataError("only https redirect URIs are accepted");
      }
    }
    return uris;
  }

  private normalize(input: RegistrationInput, uris: string[]): OAuthClientInformationFull {
    const grants = input.grant_types ?? ["authorization_code"];
    if (
      !grants.includes("authorization_code") ||
      grants.some((grant) => grant !== "authorization_code" && grant !== "refresh_token")
    ) {
      throw new InvalidClientMetadataError("expected authorization_code with optional refresh_token");
    }
    const responses = input.response_types ?? ["code"];
    if (responses.length !== 1 || responses[0] !== "code") {
      throw new InvalidClientMetadataError("only the code response type is supported");
    }
    const auth = input.token_endpoint_auth_method ?? "none";
    if (auth !== "none" && auth !== "client_secret_post") {
      throw new InvalidClientMetadataError("expected none or client_secret_post");
    }
    if (auth === "client_secret_post" && !input.client_secret) {
      throw new InvalidClientMetadataError("confidential registration requires a client secret");
    }

    // The SDK supplies the confidential secret. Persist only the
    // fields used for client authentication, consent and grant selection.
    const client: OAuthClientInformationFull = {
      client_id: input.client_id ?? `dyn-${randomBytes(16).toString("hex")}`,
      client_id_issued_at: input.client_id_issued_at ?? Math.floor(Date.now() / 1000),
      redirect_uris: [...uris],
      grant_types: [...grants],
      response_types: [...responses],
      token_endpoint_auth_method: auth,
    };
    if (auth === "client_secret_post") {
      client.client_secret = input.client_secret;
      client.client_secret_expires_at = input.client_secret_expires_at ?? 0;
    }
    if (input.client_name) client.client_name = input.client_name;
    return client;
  }

  register(input: RegistrationInput): OAuthClientInformationFull {
    const uris = this.validateRedirects(input);
    if (!uris.every((uri) => this.redirectUris.includes(uri))) {
      throw new InvalidClientMetadataError("redirect URI is not configured for this server");
    }
    if (this.clients.size >= MAX_DYNAMIC_CLIENTS) {
      throw new InvalidClientMetadataError("dynamic client registration limit reached");
    }
    if (!this.writable) throw new TemporarilyUnavailableError("client registry unavailable");

    const client = this.normalize(input, uris);
    this.persist([...this.clients.values(), client]);
    this.clients.set(client.client_id, client);
    return client;
  }

  remove(clientId: string): boolean {
    if (!this.writable) throw new TemporarilyUnavailableError("client registry unavailable");
    if (!this.clients.has(clientId)) return false;
    this.persist([...this.clients.values()].filter((client) => client.client_id !== clientId));
    return this.clients.delete(clientId);
  }

  // Publish changes in memory only after the atomic replacement succeeds.
  private persist(clients: OAuthClientInformationFull[]): void {
    const body = JSON.stringify({ clients }, null, 2) + "\n";
    const dir = path.dirname(this.registrationsPath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.registrationsPath}.${randomBytes(16).toString("hex")}.tmp`;
    try {
      fs.writeFileSync(tmp, body, { flag: "wx", mode: 0o600, flush: true });
      fs.renameSync(tmp, this.registrationsPath);
    } catch (error) {
      fs.rmSync(tmp, { force: true });
      throw error;
    }
    // As in the token store, sync the rename where supported. The file has
    // already changed, so a directory error must not prevent the map update.
    try {
      const fd = fs.openSync(dir, "r");
      try {
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      // Not all platforms support opening and syncing a directory.
    }
  }

  getClient(clientId: string): OAuthClientInformationFull | undefined {
    const client = this.clients.get(clientId);
    // A callback removed by the operator must not survive via a saved registration.
    return client?.redirect_uris.every((uri) => this.redirectUris.includes(uri)) ? client : undefined;
  }
}

export interface OAuthClientsStore extends OAuthRegisteredClientsStore {
  removeDynamicClient(clientId: string): boolean;
}

/** The configured client always takes precedence over registrations on disk. */
export function createOAuthClientsStore(config: ParsedOAuthConfig, tokensPath?: string): OAuthClientsStore {
  const dynamic = new DynamicClientRegistry(
    path.join(path.dirname(tokensPath ?? defaultTokensPath()), "oauth-clients.json"),
    config.redirectUris,
  );
  const configured: OAuthClientInformationFull = {
    client_id: config.clientId,
    redirect_uris: config.redirectUris,
    token_endpoint_auth_method: config.tokenEndpointAuthMethod,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  };
  // The SDK requires a secret at exchange time only if the store supplies one.
  if (config.tokenEndpointAuthMethod !== "none") configured.client_secret = config.clientSecret;
  return {
    getClient: (id) => id === configured.client_id ? configured : dynamic.getClient(id),
    registerClient: (input) => dynamic.register(input),
    removeDynamicClient: (id) => id !== configured.client_id && dynamic.remove(id),
  };
}
