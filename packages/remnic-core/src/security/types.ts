/**
 * Shared types for issue #1955 security settings and origin metadata.
 */

import type { InjectionScreenProfile } from "./injection-screen.js";
export type MemoryInjectionDefenseMode =
  | "custom"
  | "off"
  | "fencing"
  | "quarantine"
  | "layered";

export interface SecurityConfig {
  memoryInjectionDefenseMode: MemoryInjectionDefenseMode;
  originAuthorityEnabled: boolean;
  injectionScreenEnabled: boolean;
  /** Screen-rule weighting: `custom` mode -> "default", named modes -> "hardened". */
  injectionScreenProfile: InjectionScreenProfile;
  untrustedOrigins: string[];
  /**
   * True when the operator authored the list (config key or REMNIC/ENGRAM
   * untrustedOrigins env) rather than inheriting a derived default. The
   * plugin CLI receives only the parsed config, so downstream surfaces
   * (quarantine sweep) use this flag to avoid widening the derived recall
   * default into `unknown` or dropping `connector:*`.
   */
  untrustedOriginsAuthored?: boolean;
}

export interface OriginMetadata {
  origin?: string;
}
export type { AmbientCaptureProvenance, BufferTurnOwner } from "../buffer-turn-helpers.js";
