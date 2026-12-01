#!/usr/bin/env python3
"""The one place a real multi-document MongoDB transaction is started.

Claim and combine must copy the account journal and consume the device source
atomically: both commit, or neither does. This runner wraps PyMongo's
``with_transaction`` with snapshot reads and majority writes and hands the live
``ClientSession`` to the operation, which passes it to every store call. PyMongo
retries transient transaction errors and unknown commit results; when those
retries are exhausted the failure surfaces as ``StoreBusy`` (HTTP 503), never as
a silent fall back to two independent writes.

Tests inject an in-memory runner because mongomock has no transactions; the
production application always registers this one.
"""

from pymongo.errors import ConnectionFailure, PyMongoError
from pymongo.read_concern import ReadConcern
from pymongo.write_concern import WriteConcern

from . import store


class SyncTransactions:
    """Run one sync operation inside a real session-backed transaction."""

    def run(self, db, operation):
        """Return ``operation(session)`` committed atomically.

        ``operation`` receives the ``ClientSession`` and must thread it through
        every read and write. Snapshot reads keep the retry's view consistent;
        majority writes make the commit durable before it is acknowledged.
        """
        # start_session() is inside the try: failing to acquire a session is
        # itself a connection error and must map to StoreBusy (503), not leak as
        # an unhandled exception (500).
        try:
            with db.client.start_session() as session:
                return session.with_transaction(
                    operation,
                    read_concern=ReadConcern("snapshot"),
                    write_concern=WriteConcern(w="majority"),
                )
        except PyMongoError as error:
            # Exhausted transient/unknown-commit retries (or a connection
            # failure) are retryable busy states, not a logic error. Any
            # other failure propagates so it is not masked as a 503.
            if (
                error.has_error_label("TransientTransactionError")
                or error.has_error_label("UnknownTransactionCommitResult")
                or isinstance(error, ConnectionFailure)
            ):
                raise store.StoreBusy(
                    "The journal is busy; try again."
                ) from error
            raise
