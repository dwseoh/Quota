"""Hourly limit on chat requests per visitor."""

from datetime import datetime, timedelta, timezone
from ipaddress import ip_address, ip_network

from fastapi import HTTPException, Request

from app.config import settings
from app.db.mongodb import get_chat_visitors_collection

WINDOW = timedelta(hours=1)
_index_created = False


def get_visitor(request: Request) -> str:
    forwarded = ",".join(request.headers.getlist("x-forwarded-for"))
    # Cloud Run adds the real address last, and callers can forge the ones before it
    address = forwarded.split(",")[-1].strip()
    if not address and request.client:
        address = request.client.host
    try:
        ip = ip_address(address)
    except ValueError:
        return address
    # one IPv6 connection can use any address in its /64
    return str(ip_network((ip, 64), strict=False)) if ip.version == 6 else str(ip)


async def enforce_chat_limit(request: Request) -> None:
    global _index_created
    collection = get_chat_visitors_collection()
    if not _index_created:
        await collection.create_index("at", expireAfterSeconds=int(WINDOW.total_seconds()))
        _index_created = True

    visitor = get_visitor(request)
    now = datetime.now(timezone.utc)
    limit = settings.chat_limit_per_hour
    await collection.update_one({"_id": visitor}, {"$set": {"at": now}}, upsert=True)
    # one atomic update both checks and counts, so parallel requests on any instance can't pass the limit
    counted = await collection.update_one(
        {
            "_id": visitor,
            "$or": [
                {f"times.{limit - 1}": {"$exists": False}},
                {"times.0": {"$lte": now - WINDOW}},
            ],
        },
        {"$push": {"times": {"$each": [now], "$slice": -limit}}},
    )
    if counted.matched_count == 0:
        raise HTTPException(status_code=429, detail="Chat limit reached. Try again later.")
