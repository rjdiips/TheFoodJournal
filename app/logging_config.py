"""Bounded loggers for model and image-generation calls."""

import logging
import sys
from logging.handlers import RotatingFileHandler

from .config import IMAGE_LOG_FILE, LOG_DIR, LOG_FILE

LOGGER = logging.getLogger("nutriparse.llm")
IMAGE_LOGGER = logging.getLogger("nutriparse.image")


def configure_logging(to_stdout: bool = False):
    """Write bounded, structured AI and image logs to files or stdout.

    A host with no persistent disk passes ``to_stdout=True``; repeated calls
    replace the previous handlers so a settings reload never stacks them.
    """
    formatter = logging.Formatter("%(asctime)s %(levelname)s %(message)s")
    if not to_stdout:
        LOG_DIR.mkdir(parents=True, exist_ok=True)
    for logger, log_file in (
        (LOGGER, LOG_FILE),
        (IMAGE_LOGGER, IMAGE_LOG_FILE),
    ):
        for existing in list(logger.handlers):
            logger.removeHandler(existing)
            existing.close()
        if to_stdout:
            handler = logging.StreamHandler(sys.stdout)
        else:
            handler = RotatingFileHandler(
                log_file, maxBytes=2_000_000, backupCount=5, encoding="utf-8"
            )
        handler.setFormatter(formatter)
        logger.setLevel(logging.INFO)
        logger.addHandler(handler)
        logger.propagate = False
