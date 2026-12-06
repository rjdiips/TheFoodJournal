#!/usr/bin/env python3
"""Frontend asset references stay resolvable after the folder split.

The browser app has no build step, so a renamed file is a 404 at runtime rather
than a compile error. These tests make the links between pages, stylesheets, and
the ``web/`` tree fail in CI instead.
"""

import re
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
WEB_DIR = REPO_ROOT / "web"
ASSET_REFERENCE = re.compile(r'(?:src|href)="(/assets/[^"]+)"')
CSS_ASSET_URL = re.compile(r"url\(['\"](/assets/[^'\"]+)['\"]\)")
CSS_IMPORT = re.compile(r'@import url\("([^"]+)"\)')
SCRIPT_TAG = re.compile(r"<script\b([^>]*)>", re.IGNORECASE)
MODULE_SPECIFIER = re.compile(r'(?:\bfrom|\bimport)\s+[\'"]((?:\.{1,2}/|/)[^\'"]+)[\'"]')


class TestAssetReferences(unittest.TestCase):
    def test_every_asset_used_by_a_page_exists(self):
        for page in sorted((WEB_DIR / "pages").glob("*.html")):
            for reference in ASSET_REFERENCE.findall(page.read_text(encoding="utf-8")):
                with self.subTest(page=page.name, asset=reference):
                    target = WEB_DIR / reference.removeprefix("/assets/")
                    self.assertTrue(target.is_file(), f"{page.name} references missing {reference}")

    def test_legacy_css_manifests_import_real_files(self):
        for manifest in sorted((WEB_DIR / "css").glob("*.css")):
            for reference in CSS_IMPORT.findall(manifest.read_text(encoding="utf-8")):
                with self.subTest(manifest=manifest.name, asset=reference):
                    target = WEB_DIR / reference.removeprefix("/assets/")
                    self.assertTrue(target.is_file(), f"{manifest.name} imports missing {reference}")

    def test_every_font_and_css_asset_url_exists(self):
        for sheet in sorted((WEB_DIR / "css").rglob("*.css")):
            for reference in CSS_ASSET_URL.findall(sheet.read_text(encoding="utf-8")):
                with self.subTest(sheet=sheet.name, asset=reference):
                    target = WEB_DIR / reference.removeprefix("/assets/")
                    self.assertTrue(target.is_file(), f"{sheet.name} references missing {reference}")

    def test_every_module_import_resolves_to_a_file(self):
        for script in sorted((WEB_DIR / "js").rglob("*.js")):
            source = script.read_text(encoding="utf-8")
            for specifier in MODULE_SPECIFIER.findall(source):
                with self.subTest(script=script.name, specifier=specifier):
                    if specifier.startswith("/assets/"):
                        target = WEB_DIR / specifier.removeprefix("/assets/")
                    else:
                        target = (script.parent / specifier).resolve()
                    self.assertTrue(target.is_file(), f"{script.name} imports missing {specifier}")


class TestComposeModuleGraph(unittest.TestCase):
    def test_compose_page_loads_one_module_entry(self):
        page = (WEB_DIR / "pages" / "nutriparse.html").read_text(encoding="utf-8")
        scripts = SCRIPT_TAG.findall(page)

        self.assertEqual(len(scripts), 1, "Compose should load one entry script, not a classic chain")
        self.assertIn('type="module"', scripts[0])
        self.assertIn('src="/assets/js/nutriparse/boot.js"', scripts[0])

    def test_compose_imports_the_journal_client_module(self):
        journal = (WEB_DIR / "js" / "nutriparse" / "journal.js").read_text(encoding="utf-8")
        store = (WEB_DIR / "js" / "journal-store.js").read_text(encoding="utf-8")

        self.assertIn("from '../journal-store.js'", journal)
        for name in ("read", "addEntries", "updateEntries", "removeEntry", "setGoal", "claimBrowserEntries"):
            self.assertRegex(store, rf"export\s+(?:const|async function|function)\s+{name}\b")

    def test_compose_has_no_use_soon_leftovers(self):
        page = (WEB_DIR / "pages" / "nutriparse.html").read_text(encoding="utf-8")
        entry = (WEB_DIR / "js" / "nutriparse.js").read_text(encoding="utf-8")
        request = (WEB_DIR / "js" / "nutriparse" / "request.js").read_text(encoding="utf-8")
        styles = (WEB_DIR / "css" / "nutriparse" / "compose.css").read_text(encoding="utf-8")

        for source in (page, entry, request):
            with self.subTest():
                self.assertNotIn("useSoon", source)
                self.assertNotIn("use_soon", source)
        self.assertNotIn("field--soon", styles)

    def test_compose_feature_modules_do_not_reach_for_globals(self):
        modules = [WEB_DIR / "js" / "nutriparse.js", *(WEB_DIR / "js" / "nutriparse").glob("*.js")]
        for module in modules:
            source = module.read_text(encoding="utf-8")
            with self.subTest(module=module.name):
                self.assertNotIn("JournalStore", source)
                self.assertNotIn("window.Config", source)


class TestFoodJournalModuleGraph(unittest.TestCase):
    def test_food_journal_page_loads_one_module_entry(self):
        page = (WEB_DIR / "pages" / "food-journal.html").read_text(encoding="utf-8")
        scripts = SCRIPT_TAG.findall(page)

        self.assertEqual(len(scripts), 1, "Food Journal should load one entry script")
        self.assertIn('type="module"', scripts[0])
        self.assertIn('src="/assets/js/food-journal.js"', scripts[0])
        self.assertNotIn("journal-client.js", page)

    def test_food_journal_imports_the_shared_clients(self):
        source = (WEB_DIR / "js" / "food-journal.js").read_text(encoding="utf-8")

        self.assertIn("from './journal-store.js'", source)
        self.assertIn("from './config-module.js'", source)
        self.assertNotIn("JournalStore", source)
        self.assertNotIn("window.Config", source)

    def test_no_shared_global_declaration_remains(self):
        self.assertFalse((WEB_DIR / "js" / "shared-globals.d.ts").exists())
        for name in ("tsconfig.json", "tsconfig.food-journal.json"):
            config = (REPO_ROOT / name).read_text(encoding="utf-8")
            with self.subTest(config=name):
                self.assertNotIn("shared-globals", config)

    def test_legacy_journal_client_stays_a_classic_compatibility_shim(self):
        client = (WEB_DIR / "js" / "journal-client.js").read_text(encoding="utf-8")

        self.assertNotRegex(client, r"(?m)^\s*export\b")
        self.assertIn("JournalStore: {", client)
        for name in ("read", "addEntries", "updateEntries", "removeEntry", "setGoal", "claimBrowserEntries"):
            self.assertIn(f"{name}: forward('{name}')", client)


class TestFoodJournalAuthAssets(unittest.TestCase):
    """The Food Journal mounts the shared account UI without a build step."""

    def setUp(self):
        self.page = (WEB_DIR / "pages" / "food-journal.html").read_text(encoding="utf-8")

    def test_one_auth_slot_sits_in_the_masthead(self):
        self.assertEqual(self.page.count('id="authSlot"'), 1, "exactly one account mount point")
        header = self.page.split("<nav")[0]
        self.assertIn('id="authSlot"', header, "the account slot belongs to the masthead")

    def test_shared_auth_stylesheet_is_linked_and_exists(self):
        self.assertIn('href="/assets/css/auth/dialog.css"', self.page)
        self.assertTrue((WEB_DIR / "css" / "auth" / "dialog.css").is_file())

    def test_history_restore_controls_are_individually_addressable(self):
        for element_id in (
            "journalIdField", "accountNote", "restoreNote", "journalIdInput",
            "restoreIdBtn", "deleteJournalBtn",
        ):
            with self.subTest(id=element_id):
                self.assertEqual(self.page.count(f'id="{element_id}"'), 1)

    def test_food_journal_boot_imports_resolvable_auth_modules(self):
        entry = (WEB_DIR / "js" / "food-journal.js").read_text(encoding="utf-8")
        self.assertIn("from './food-journal-auth.js'", entry)
        for name in (
            "createAuthSession", "createAuthDialog", "createFirebaseClient",
            "sendJson", "mountFoodJournalAuth",
        ):
            with self.subTest(name=name):
                self.assertIn(name, entry)
        for specifier in MODULE_SPECIFIER.findall(entry):
            with self.subTest(specifier=specifier):
                target = (WEB_DIR / "js" / specifier).resolve()
                self.assertTrue(target.is_file(), f"food-journal.js imports missing {specifier}")

    def test_auth_mount_imports_resolve_to_real_files(self):
        module = WEB_DIR / "js" / "food-journal-auth.js"
        self.assertTrue(module.is_file(), "the Food Journal account mount must exist")
        source = module.read_text(encoding="utf-8")
        self.assertIn("from './auth/page-state.js'", source)
        for specifier in MODULE_SPECIFIER.findall(source):
            with self.subTest(specifier=specifier):
                target = (module.parent / specifier).resolve()
                self.assertTrue(target.is_file(), f"food-journal-auth.js imports missing {specifier}")


class TestComposeAuthAssets(unittest.TestCase):
    """Compose shares the account UI and the active journal with no build step."""

    def setUp(self):
        self.page = (WEB_DIR / "pages" / "nutriparse.html").read_text(encoding="utf-8")
        self.boot = (WEB_DIR / "js" / "nutriparse" / "boot.js").read_text(encoding="utf-8")
        self.auth = WEB_DIR / "js" / "nutriparse" / "auth.js"
        self.journal = (WEB_DIR / "js" / "nutriparse" / "journal.js").read_text(encoding="utf-8")

    def test_one_auth_slot_sits_in_the_top_bar(self):
        self.assertEqual(self.page.count('id="authSlot"'), 1, "exactly one account mount point")
        header = self.page.split("</header>")[0]
        self.assertIn('id="authSlot"', header, "the account slot belongs to the top bar")
        self.assertIn('class="auth-slot"', header, "the shared auth styles own the slot")

    def test_shared_auth_stylesheet_is_linked_and_exists(self):
        self.assertIn('href="/assets/css/auth/dialog.css"', self.page)
        self.assertTrue((WEB_DIR / "css" / "auth" / "dialog.css").is_file())

    def test_compose_auth_module_is_the_shared_mount(self):
        self.assertTrue(self.auth.is_file(), "the Compose account mount must exist")
        source = self.auth.read_text(encoding="utf-8")
        self.assertIn("from '../auth/page-state.js'", source)
        for name in ("mountComposeAuth", "loadComposeJournal"):
            with self.subTest(name=name):
                self.assertRegex(source, rf"export\s+(?:async\s+)?function\s+{name}\b")
        for specifier in MODULE_SPECIFIER.findall(source):
            with self.subTest(specifier=specifier):
                target = (self.auth.parent / specifier).resolve()
                self.assertTrue(target.is_file(), f"nutriparse/auth.js imports missing {specifier}")

    def test_compose_boot_resolves_auth_before_the_journal_and_keeps_queries(self):
        for name in (
            "createAuthSession", "createAuthDialog", "createFirebaseClient",
            "sendJson", "mountComposeAuth", "loadComposeJournal", "migrateLegacyJournal",
        ):
            with self.subTest(name=name):
                self.assertIn(name, self.boot)
        # Sample and ?view= deep links are handled before the auth wait.
        self.assertIn("params.get('sample')", self.boot)
        self.assertIn("const requestedView = params.get('view')", self.boot)
        # Timeouts/config still start independently of auth.
        self.assertIn("state.configReady = Config.load()", self.boot)

    def test_compose_journal_exposes_a_one_shot_migration(self):
        self.assertRegex(self.journal, r"export\s+async\s+function\s+migrateLegacyJournal\b")
        self.assertRegex(self.journal, r"export\s+async\s+function\s+loadJournal\(")
        self.assertIn("{ migrate = true }", self.journal)


if __name__ == "__main__":
    unittest.main()
