"""Secrets must never reach Memories, Chat History, or Knowledge."""
import pytest

from holocore.engine import HoloCoreEngine
from holocore.policy import PrivacyPolicy

# Assembled from parts so repository secret scanners do not flag this file.
SECRETS = {
    "aws": "AKIA" + "IOSFODNN7EXAMPLE",
    "github": "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8",
    "github_pat": "github_pat_" + "11ABCDEFG0abcdefghijkl_mnopqrstuvwxyz0123456789",
    "slack": "xoxb-" + "123456789012-abcdefghijklmnop",
    "sk": "sk-" + "proj-abcdefghijklmnopqrstuvwxyz012345",
    "stripe": "sk_live_" + "abcdefghijklmnop1234",
    "google": "AIza" + "SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q",
    "jwt": "eyJhbGciOiJIUzI1NiJ9" + ".eyJzdWIiOiIxMjM0NTY3ODkwIn0" + ".dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk",
    "bearer": "Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MA",
    "password": "hunter2-correct-horse",
    "pem": "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC",
}


def _chat() -> list[dict[str, str]]:
    s = SECRETS
    return [
        {"role": "user", "content": f"We decided to deploy with AWS key {s['aws']} and the GitHub token {s['github']}."},
        {"role": "assistant", "content": f"Noted. The fine-grained token is {s['github_pat']} and Slack uses {s['slack']}."},
        {"role": "user", "content": f"The model key is {s['sk']}, Stripe is {s['stripe']}, Maps is {s['google']}."},
        {"role": "assistant", "content": f"The session JWT was {s['jwt']} and the header was Authorization: Bearer {s['bearer']}."},
        {"role": "user", "content": f"Set DB_PASSWORD={s['password']} in the env file.\n-----BEGIN RSA PRIVATE KEY-----\n{s['pem']}\n-----END RSA PRIVATE KEY-----"},
    ]


def _stored_text(engine: HoloCoreEngine) -> str:
    config, world = engine.router.config, engine.router.world_id
    parts = [shard.content for shard in engine.router.memories.shards(world=world)]
    parts += [f"{entry.title}\n{entry.content}" for entry in engine.router.memories.timeline(world=world, limit=1000)]
    for folder in (config.raw_chats_path, config.vault):
        parts += [path.read_text(encoding="utf-8") for path in folder.rglob("*") if path.is_file()]
    return "\n".join(parts)


def test_captured_chat_stores_no_secret(tmp_path):
    engine = HoloCoreEngine(tmp_path)
    result = engine.ingest_chat(_chat(), source="claude:test")
    assert result["archive_entry"]["promoted"]
    stored = _stored_text(engine)
    assert "[REDACTED]" in stored
    for name, secret in SECRETS.items():
        assert secret not in stored, name
    engine.router.memories.close()


def test_remembered_detail_stores_no_secret(tmp_path):
    engine = HoloCoreEngine(tmp_path)
    engine.remember(f"The staging api_key = {SECRETS['sk']} expires in March.")
    stored = _stored_text(engine)
    assert SECRETS["sk"] not in stored and "expires in March" in stored
    engine.router.memories.close()


@pytest.mark.parametrize("text", [
    'api_key = os.getenv("OPENAI_API_KEY")',
    "max_tokens = 4096",
    "token = get_access_token()",
    "The password field is required and the token bucket refills every second.",
    "Use a bearer token in the Authorization header.",
    "secret: ${{ secrets.DEPLOY_KEY }}",
])
def test_ordinary_technical_text_is_left_alone(text):
    assert PrivacyPolicy().redact(text) == text


def test_user_patterns_extend_defaults_and_defaults_can_be_disabled():
    extended = PrivacyPolicy.from_config({"redact_patterns": [r"EMP-\d{6}"]})
    assert extended.redact(f"badge EMP-123456 key {SECRETS['aws']}") == "badge [REDACTED] key [REDACTED]"
    off = PrivacyPolicy.from_config({"redact_defaults": False})
    assert off.redact(SECRETS["aws"]) == SECRETS["aws"]


def test_doctor_reports_secrets_already_stored(tmp_path):
    engine = HoloCoreEngine(tmp_path)
    engine.router.ensure_memory_scope()
    engine.router.memories.ingest(f"old key {SECRETS['github']}", world=engine.router.world_id, sector="general", source_ref="legacy")
    engine.router.memories.ingest("nothing sensitive here", world=engine.router.world_id, sector="general", source_ref="legacy-2")
    report = engine.scan_secrets()
    assert report["memories"] == 1 and report["total"] == 1
    assert SECRETS["github"] not in str(report)
    engine.router.memories.close()
