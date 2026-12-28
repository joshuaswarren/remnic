"""Recall invalidation races with mocked Remnic calls and no wall-clock sleeps."""

from __future__ import annotations

import asyncio
from concurrent.futures import Future
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from remnic_hermes import provider as provider_module
from remnic_hermes.provider import RemnicMemoryProvider

QUERY = "what did we decide last week"
MESSAGES = [{"role": "user", "content": "The previous decision changed."}]


class Reply:
    def __init__(self, text: str) -> None:
        self.text = text
        self.started = asyncio.Event()
        self.release = asyncio.Event()

    async def deliver(self) -> dict:
        self.started.set()
        await self.release.wait()
        return {"context": self.text, "count": 1}


class Harness:
    def __init__(self, monkeypatch: pytest.MonkeyPatch, *replies: Reply) -> None:
        loop = asyncio.get_running_loop()
        monkeypatch.setattr(provider_module, "_get_loop", lambda: loop)
        self.provider = RemnicMemoryProvider({})
        sequence = iter(replies)

        async def recall(**_kwargs: object) -> dict:
            return await next(sequence).deliver()

        self.client = SimpleNamespace(recall=AsyncMock(side_effect=recall),
                                      observe=AsyncMock(return_value={"ok": True}),
                                      set_session_key=Mock())
        self.provider._client = self.client
        self.futures: list[Future] = []
        queue = self.provider._queue_prefetch_locked

        def capture(*args: str) -> Future:
            future = queue(*args)
            self.futures.append(future)
            return future

        monkeypatch.setattr(self.provider, "_queue_prefetch_locked", capture)

    def queue(self, session: str) -> None:
        self.provider.queue_prefetch(QUERY, session_id=session)

    async def observe(self, session: str) -> None:
        await self.provider._observe_and_invalidate_async(session_key=session, messages=MESSAGES)

    def cached(self, session: str) -> str | None:
        with self.provider._prefetch_lock:
            return self.provider._get_prefetch_cache_locked(f"{session}\0{QUERY}")

    async def finish(self, index: int, reply: Reply) -> str:
        reply.release.set()
        return await asyncio.wait_for(asyncio.wrap_future(self.futures[index]), timeout=3)


def test_observation_rejects_a_late_prefetch_snapshot(monkeypatch: pytest.MonkeyPatch) -> None:
    async def scenario() -> None:
        old, fresh = Reply("old snapshot"), Reply("after observation")
        harness = Harness(monkeypatch, old, fresh)
        harness.queue("project")
        await old.started.wait()

        await harness.observe("project")
        harness.client.observe.assert_awaited_once_with(session_key="project", messages=MESSAGES)
        assert await harness.finish(0, old) == ""
        assert harness.cached("project") is None

        harness.queue("project")
        await fresh.started.wait()
        assert "after observation" in await harness.finish(1, fresh)
        assert "after observation" in (harness.cached("project") or "")

    asyncio.run(asyncio.wait_for(scenario(), timeout=8))


@pytest.mark.parametrize("old_finishes_first", [True, False])
def test_replacement_prefetch_owns_its_slot_after_invalidation(monkeypatch: pytest.MonkeyPatch,
                                                           old_finishes_first: bool) -> None:
    async def scenario() -> None:
        old, fresh = Reply("old snapshot"), Reply("fresh snapshot")
        harness = Harness(monkeypatch, old, fresh)
        harness.queue("project")
        await old.started.wait()
        await harness.observe("project")

        # An old in-flight request may still return, but cannot delay a new
        # recall now that the observation succeeded.
        harness.queue("project")
        assert len(harness.futures) == 2
        await fresh.started.wait()
        if old_finishes_first:
            assert await harness.finish(0, old) == ""
            assert harness.cached("project") is None
            harness.queue("project")
            assert len(harness.futures) == 2  # old cleanup cannot clear the new ticket
            assert "fresh snapshot" in await harness.finish(1, fresh)
        else:
            assert "fresh snapshot" in await harness.finish(1, fresh)
            assert await harness.finish(0, old) == ""  # old writer cannot overwrite a newer cache entry
        assert "fresh snapshot" in (harness.cached("project") or "")
        assert harness.client.recall.await_count == 2

    asyncio.run(asyncio.wait_for(scenario(), timeout=8))


def test_observation_does_not_invalidate_other_sessions(monkeypatch: pytest.MonkeyPatch) -> None:
    async def scenario() -> None:
        project, sibling = Reply("project snapshot"), Reply("sibling snapshot")
        harness = Harness(monkeypatch, project, sibling)
        harness.queue("project")
        await project.started.wait()
        harness.queue("project-sibling")
        await sibling.started.wait()
        await harness.observe("project")

        assert await harness.finish(0, project) == ""
        assert "sibling snapshot" in await harness.finish(1, sibling)
        assert harness.cached("project") is None
        assert "sibling snapshot" in (harness.cached("project-sibling") or "")

    asyncio.run(asyncio.wait_for(scenario(), timeout=8))


def test_session_switch_retires_all_pending_prefetches(monkeypatch: pytest.MonkeyPatch) -> None:
    async def scenario() -> None:
        old, sibling = Reply("old session"), Reply("second session")
        harness = Harness(monkeypatch, old, sibling)
        harness.queue("old")
        await old.started.wait()
        harness.queue("sibling")
        await sibling.started.wait()

        harness.provider.on_session_switch("new")
        harness.client.set_session_key.assert_called_once_with("new")
        assert await harness.finish(0, old) == ""
        assert await harness.finish(1, sibling) == ""
        assert harness.cached("old") is None and harness.cached("sibling") is None

    asyncio.run(asyncio.wait_for(scenario(), timeout=8))


def test_failed_observation_does_not_revoke_the_current_prefetch(monkeypatch: pytest.MonkeyPatch) -> None:
    async def scenario() -> None:
        current = Reply("current snapshot")
        harness = Harness(monkeypatch, current)
        harness.client.observe.side_effect = RuntimeError("observation failed")
        harness.queue("project")
        await current.started.wait()

        with pytest.raises(RuntimeError, match="observation failed"):
            await harness.observe("project")

        assert "current snapshot" in await harness.finish(0, current)
        assert "current snapshot" in (harness.cached("project") or "")

    asyncio.run(asyncio.wait_for(scenario(), timeout=8))


def test_prefetch_still_coalesces_and_warms_without_invalidation(monkeypatch: pytest.MonkeyPatch) -> None:
    async def scenario() -> None:
        current = Reply("current snapshot")
        harness = Harness(monkeypatch, current)
        harness.queue("project")
        await current.started.wait()
        harness.queue("project")
        assert len(harness.futures) == 1
        finished = await harness.finish(0, current)
        assert "current snapshot" in finished
        assert harness.provider.prefetch(QUERY, session_id="project") == finished
        assert harness.client.recall.await_count == 1

    asyncio.run(asyncio.wait_for(scenario(), timeout=8))
