"""
THEIA - Server-Sent Events broadcast manager
"""
import asyncio
import json
from typing import Any


class SSEManager:
    """Simple broadcast SSE manager for real-time events."""

    def __init__(self):
        self._clients: list[asyncio.Queue] = []

    async def subscribe(self) -> asyncio.Queue:
        queue: asyncio.Queue = asyncio.Queue(maxsize=100)
        self._clients.append(queue)
        return queue

    def unsubscribe(self, queue: asyncio.Queue):
        if queue in self._clients:
            self._clients.remove(queue)

    async def broadcast(self, event_type: str, data: Any):
        payload = json.dumps({"type": event_type, "data": data})
        dead: list[asyncio.Queue] = []
        for q in self._clients:
            try:
                q.put_nowait(payload)
            except asyncio.QueueFull:
                # A client that stalls (phone asleep, weak link) fills its queue in about 25 s
                # at 4 frames/s. Removing it here left its HTTP response open and still fed by
                # heartbeats, so the screen looked connected while receiving nothing, until a
                # reload. Drop its oldest message instead: live detections supersede each
                # other, and a client that is really gone is removed by the stream's `finally`.
                try:
                    q.get_nowait()
                    q.put_nowait(payload)
                except (asyncio.QueueEmpty, asyncio.QueueFull):
                    dead.append(q)
        for q in dead:
            self._clients.remove(q)

    @property
    def client_count(self) -> int:
        return len(self._clients)


sse_manager = SSEManager()
