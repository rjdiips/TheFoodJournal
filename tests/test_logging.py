#!/usr/bin/env python3
"""LOG_TO_STDOUT switches both AI loggers to stdout."""

import logging
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from app import logging_config


class TestLoggingConfiguration(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name)
        self.clear_handlers()
        self.addCleanup(self.clear_handlers)

    def clear_handlers(self):
        for logger in (logging_config.LOGGER, logging_config.IMAGE_LOGGER):
            for handler in list(logger.handlers):
                logger.removeHandler(handler)
                handler.close()

    def configure(self, **kwargs):
        log_dir = self.root / "logs"
        with mock.patch.object(logging_config, "LOG_DIR", log_dir), \
             mock.patch.object(logging_config, "LOG_FILE", log_dir / "llm.log"), \
             mock.patch.object(logging_config, "IMAGE_LOG_FILE", log_dir / "image.log"):
            logging_config.configure_logging(**kwargs)
        return log_dir

    def test_stdout_mode_adds_stream_handlers_and_creates_no_log_directory(self):
        log_dir = self.configure(to_stdout=True)
        for logger in (logging_config.LOGGER, logging_config.IMAGE_LOGGER):
            self.assertEqual(len(logger.handlers), 1)
            self.assertIsInstance(logger.handlers[0], logging.StreamHandler)
            self.assertNotIsInstance(logger.handlers[0], logging.FileHandler)
            self.assertIs(logger.handlers[0].stream, sys.stdout)
        self.assertFalse(log_dir.exists())

    def test_file_mode_still_writes_the_named_log_file(self):
        log_dir = self.configure()
        logging_config.LOGGER.info("lock-step-message")
        for handler in logging_config.LOGGER.handlers:
            handler.flush()
        self.assertIn(
            "lock-step-message",
            (log_dir / "llm.log").read_text(encoding="utf-8"),
        )

    def test_reconfiguring_replaces_handlers_instead_of_stacking_them(self):
        self.configure()
        self.configure(to_stdout=True)
        for logger in (logging_config.LOGGER, logging_config.IMAGE_LOGGER):
            self.assertEqual(len(logger.handlers), 1)


if __name__ == "__main__":
    unittest.main()
