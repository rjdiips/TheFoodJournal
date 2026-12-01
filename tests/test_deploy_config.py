#!/usr/bin/env python3
"""The Render Blueprint must match the deployment contract."""

import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent

FIREBASE_KEYS = (
    "FIREBASE_ADMIN_CREDENTIALS_JSON",
    "FIREBASE_API_KEY",
    "FIREBASE_AUTH_DOMAIN",
    "FIREBASE_PROJECT_ID",
    "FIREBASE_APP_ID",
)

try:
    import yaml
except Exception as error:  # pragma: no cover - only without PyYAML
    yaml = None
    SKIP_REASON = f"PyYAML is unavailable: {error}"


@unittest.skipUnless(yaml is not None, globals().get("SKIP_REASON", ""))
class TestRenderBlueprint(unittest.TestCase):
    def setUp(self):
        self.service = yaml.safe_load(
            (REPO_ROOT / "render.yaml").read_text(encoding="utf-8")
        )["services"][0]

    def test_the_service_is_a_free_python_web_service_in_singapore(self):
        self.assertEqual(self.service["type"], "web")
        self.assertEqual(self.service["runtime"], "python")
        self.assertEqual(self.service["plan"], "free")
        self.assertEqual(self.service["region"], "singapore")
        self.assertEqual(self.service["healthCheckPath"], "/health")

    def test_the_build_uses_the_lockfile_and_the_start_binds_the_injected_port(self):
        self.assertEqual(
            self.service["buildCommand"], "pip install -r requirements.lock"
        )
        command = self.service["startCommand"]
        self.assertIn("--host 0.0.0.0", command)
        self.assertIn("--port $PORT", command)
        self.assertIn("--proxy-headers", command)
        self.assertIn("--forwarded-allow-ips=*", command)

    def test_production_disables_local_images_and_sends_logs_to_stdout(self):
        env = {item["key"]: item.get("value") for item in self.service["envVars"]}
        self.assertEqual(env["MONGODB_DB"], "calorie-tracker")
        self.assertEqual(env["LOCAL_IMAGE_GENERATION_ENABLED"], "false")
        self.assertEqual(env["LOG_TO_STDOUT"], "true")
        for key in (
            "OPENROUTER_API_KEY",
            "OPENROUTER_TOKEN",
            "OPEN_ROUTER_API_KEY",
            "LLM_API_KEY",
        ):
            self.assertNotIn(key, env)

    def test_readme_documents_the_start_command(self):
        readme = (REPO_ROOT / "README.md").read_text(encoding="utf-8")
        self.assertIn(self.service["startCommand"], readme)

    def test_production_pins_a_free_model_the_free_tier_can_run(self):
        env = {item["key"]: item.get("value") for item in self.service["envVars"]}
        model = env["OPENROUTER_MODEL"]
        self.assertTrue(
            model == "openrouter/free" or model.endswith(":free"),
            f"{model} is not a free model; the 50-a-day free quota would not apply",
        )
        self.assertEqual(env["OPENROUTER_FREE_TRIES"], "3")
        self.assertEqual(env["OPENROUTER_FREE_DAILY_CAP"], "45")

    def test_the_database_uri_is_prompted_not_committed(self):
        mongo = next(
            item for item in self.service["envVars"] if item["key"] == "MONGODB_URI"
        )
        self.assertIs(mongo.get("sync"), False)
        self.assertNotIn("value", mongo)

    def test_the_blueprint_turns_accounts_on_as_a_plain_value(self):
        env = {item["key"]: item for item in self.service["envVars"]}
        self.assertEqual(env["AUTH_ENABLED"].get("value"), "true")
        self.assertNotIn("sync", env["AUTH_ENABLED"])

    def test_firebase_secrets_are_prompted_not_committed(self):
        env = {item["key"]: item for item in self.service["envVars"]}
        for key in FIREBASE_KEYS:
            self.assertIs(env[key].get("sync"), False)
            self.assertNotIn("value", env[key])
        self.assertNotIn("private_key", (REPO_ROOT / "render.yaml").read_text())


class TestAccountsDocumentation(unittest.TestCase):
    def setUp(self):
        self.readme = (REPO_ROOT / "README.md").read_text(encoding="utf-8").lower()

    def test_the_readme_walks_the_owner_through_firebase_console_setup(self):
        for phrase in (
            "enable email/password",
            "google",
            "one account per email",
            "authorized domains",
            "localhost",
            "onrender.com",
            "reset email",
            "action url",
            "minimum of 8 characters",
        ):
            self.assertIn(phrase, self.readme)

    def test_the_readme_documents_the_service_account_least_privilege(self):
        for phrase in (
            "service account",
            "firebase authentication admin",
            "firebaseauth.users.get",
            "never commit",
        ):
            self.assertIn(phrase, self.readme)

    def test_the_readme_documents_auth_enablement_and_the_restart_rule(self):
        self.assertIn("auth_enabled=true", self.readme)
        self.assertIn("restart", self.readme)

    def test_the_readme_documents_account_combine_and_sign_out_behaviour(self):
        for phrase in (
            "device journal",
            "account journal",
            "combine journals",
            "use account journal",
            "sign out",
        ):
            self.assertIn(phrase, self.readme)

    def test_the_readme_states_that_sync_is_not_realtime(self):
        self.assertIn("no realtime sync", self.readme)
        self.assertIn("next read", self.readme)

    def test_the_readme_gives_a_two_browser_verification(self):
        self.assertIn("two browsers", self.readme)
        self.assertIn("second browser", self.readme)

    def test_the_readme_documents_the_auth_disabled_fallback(self):
        self.assertIn("auth_enabled=false", self.readme)
        self.assertIn("exactly as before", self.readme)


class TestDocumentationVocabulary(unittest.TestCase):
    def test_the_glossary_names_the_account_vocabulary(self):
        glossary = (REPO_ROOT / "GLOSSARY.md").read_text(encoding="utf-8")
        for term in (
            "**Account**:",
            "**Device journal**:",
            "**Account journal**:",
            "**Claim**:",
            "**Combine**:",
        ):
            self.assertIn(term, glossary)

    def test_the_example_environment_keeps_auth_off_and_lists_every_setting(self):
        example = (REPO_ROOT / ".env.example").read_text(encoding="utf-8")
        self.assertIn("AUTH_ENABLED=false", example)
        for key in FIREBASE_KEYS:
            self.assertIn(f"{key}=", example)
        self.assertNotIn("private_key", example.lower())


if __name__ == "__main__":
    unittest.main()
