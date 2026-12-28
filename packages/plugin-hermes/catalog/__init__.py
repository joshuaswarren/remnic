"""Hermes catalog entry point for the published Remnic memory provider."""

from agent.secret_scope import get_secret
from hermes_sdk import Plugin
from remnic_hermes import RemnicMemoryProvider

plugin = Plugin()


class CatalogMemoryProvider(RemnicMemoryProvider):
    def __init__(self):
        # An empty token tells the standalone package to search local token files.
        # Keep discovery (including schema inspection) independent of credentials.
        super().__init__({"host": "127.0.0.1", "port": 4318, "token": "unconfigured"})

    def is_available(self):
        return bool((get_secret("REMNIC_TOKEN") or "").strip())

    def initialize(self, session_id="", **kwargs):
        # Bind the active profile's secret only when Hermes starts this instance.
        token = (get_secret("REMNIC_TOKEN") or "").strip()
        if not token:
            raise RuntimeError("Set REMNIC_TOKEN in the active Hermes profile")
        self._token = token
        super().initialize(session_id, **kwargs)


plugin.memory(CatalogMemoryProvider)
