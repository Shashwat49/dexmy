import asyncio
import logging
from contextlib import asynccontextmanager, suppress

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.core.config import settings
from app.core.origins import get_allowed_frontend_origins
from app.services.class_reminder_service import process_due_class_reminders
from app.services.purchase_email_service import process_due_purchase_emails

logger = logging.getLogger(__name__)


async def _class_reminder_loop():
    interval = max(15, settings.CLASS_REMINDER_INTERVAL_SECONDS)
    while True:
        try:
            await asyncio.to_thread(process_due_class_reminders)
        except Exception:
            logger.exception("Class reminder cycle failed")
        await asyncio.sleep(interval)

async def _purchase_email_loop():
    interval = max(15, settings.PURCHASE_EMAIL_INTERVAL_SECONDS)
    while True:
        try:
            await asyncio.to_thread(process_due_purchase_emails)
        except Exception:
            logger.exception("Purchase email delivery cycle failed")
        await asyncio.sleep(interval)


@asynccontextmanager
async def lifespan(app: FastAPI):
    reminder_task = None
    purchase_email_task = None
    if settings.CLASS_REMINDERS_ENABLED and (settings.SMTP_PASSWORD or settings.RESEND_API_KEY):
        reminder_task = asyncio.create_task(_class_reminder_loop())
        logger.info("Automatic class reminders enabled (checks every %s seconds)", settings.CLASS_REMINDER_INTERVAL_SECONDS)
    else:
        logger.info("Automatic class reminders are disabled until an email provider and feature flag are configured")
    if settings.PURCHASE_EMAILS_ENABLED:
        purchase_email_task = asyncio.create_task(_purchase_email_loop())
        logger.info("Purchase email outbox enabled (checks every %s seconds)", settings.PURCHASE_EMAIL_INTERVAL_SECONDS)
    else:
        logger.info("Purchase email outbox is disabled until PURCHASE_EMAILS_ENABLED is true")
    try:
        yield
    finally:
        for task in (reminder_task, purchase_email_task):
            if task is not None:
                task.cancel()
                with suppress(asyncio.CancelledError):
                    await task


app = FastAPI(title=settings.APP_NAME, lifespan=lifespan)

# Keep CORS and CSRF on the same exact-origin allowlist.
allowed_origins = get_allowed_frontend_origins()

app.add_middleware(
    CORSMiddleware,
    allow_origins=sorted(allowed_origins),
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

from app.api.v1.router import api_router
app.include_router(api_router, prefix="/api/v1")

from app.websockets.classroom_ws import router as classroom_ws_router
app.include_router(classroom_ws_router)


@app.get("/health")
def health_check():
    return {"status": "ok"}
