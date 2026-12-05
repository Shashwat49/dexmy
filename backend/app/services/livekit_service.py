from datetime import timedelta

from livekit import api

from app.core.config import settings


def create_join_token(
    room_name: str,
    identity: str,
    name: str,
    can_publish: bool,
    publish_sources: list[str] | None = None,
    can_publish_data: bool = True,
) -> str:
    """Create a short-lived classroom token with role-appropriate publish sources.

    Student tokens include camera, microphone and screen-share sources; screen
    sharing is self-service and does not depend on a teacher-issued permission.
    """
    token = (
        api.AccessToken(settings.LIVEKIT_API_KEY, settings.LIVEKIT_API_SECRET)
        .with_identity(identity)
        .with_name(name)
        .with_grants(
            api.VideoGrants(
                room_join=True,
                room=room_name,
                can_publish=can_publish,
                can_subscribe=True,
                can_publish_data=can_publish_data,
                can_publish_sources=publish_sources,
            )
        )
        .with_ttl(timedelta(hours=3))
        .to_jwt()
    )
    return token
