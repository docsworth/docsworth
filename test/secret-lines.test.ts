import { describe, expect, it } from "vitest";
import { secretLines } from "../src/core/secret-lines.js";
import { bestInTurns, NOW } from "./helpers.js";

// Which lines `docsworth import` lists as looking like they hold a secret. Both tables are forms real
// pages have: a few thousand public ones were read for what's listed there and shouldn't be.

/** Made up, and built in pieces, so that no key is written whole in this file. */
const made = (...parts: string[]) => parts.join("");
const RANDOM = "q7Rk2ZpV9sWm4TxB8nLc3HyD6fGj5KaE1uQo";
const jwt = (payload: object) => made("ey", "JhbGciOiJIUzI1NiJ9.", Buffer.from(JSON.stringify(payload)).toString("base64url"), ".c2lnbmF0dXJl-LW1hZGUtdXA");
const day = (iso: string) => Date.parse(iso) / 1000;
const found = (text: string) => secretLines(text, NOW);
const what = (line: string) => found(line)[0]?.what ?? null;

describe("lines that look like they hold a secret", () => {
  it.each([
    ["a private key", made("-----BEGIN OPENSSH ", "PRIVATE KEY-----")],
    ["a private key", made('"private_key": "-----BEGIN ', 'PRIVATE KEY-----\\nMIIEvQ"')],
    ["a GitHub token", made("git clone https://x:gh", "p_", RANDOM, "@github.com/acme/app")],
    ["a GitHub token", made("github", "\\_pat\\_11ABCDE0Y", RANDOM)], // as Notion escapes it
    ["a GitLab token", made("glp", "at-", RANDOM.slice(0, 20))],
    ["a Slack token or webhook", made("xox", "e-1-", RANDOM)],
    ["an AWS key", made("aws configure set aws_access_key_id AK", "IAQ7RK2ZPV9SWM4TXB")],
    ["a Slack token or webhook", made("xox", "b-204857391746-5938201746352-", RANDOM.slice(0, 24))],
    ["a Slack token or webhook", made("curl https://hooks.slack", ".com/services/T02QK7RNX/B03VM2WPD/", RANDOM.slice(0, 24))],
    ["an API key", made("Use sk", "-ant-api03-", RANDOM, " for the demo")],
    ["an API key", made("sk", "_live_", RANDOM.slice(0, 24))],
    ["a login token", jwt({ sub: "1", exp: day("2026-11-03") })],
    ["a login token", `curl -H "Authorization: Bearer ${jwt({ sub: "1" })}"`],
    ["a password in an address", "postgres://admin:Tr0ub4dor@db:5432/app"],
    ["a password in an address", "mongodb://admin:P@ssw0rd@db/app"],
    ["a password", "Password: Tr0ub4dor&3"],
    ["a password", "Password:\tTr0ub4dor&3"],
    ["a password", "**Password:**\u00a0Tr0ub4dor&3"],
    ["a key or token", `**Token:**&nbsp;${RANDOM}`],
    ["a password", "password:        Tr0ub4dor&3"],
    ["a password", 'curl -d "password=winter2019&redirect_uri=https://acme.io/cb"'],
    ["a password", "jdbc:sqlserver://db.acme.io:1433;user=sa@acme;password=winter2019;encrypt=true"],
    ["a password", "**Password:** Tr0ub4dor\\*3"],
    ["a password", "- admin password is Tr0ub4dor."],
    ["a password", "The password `correct-horse-7` opens it"],
    ["a password", "(Passcode: 9x#Kq!2m)"],
    ["a password", 'creds: `{"user": "sa", "password": "winter2019"}`'],
    ["a password", 'curl -d "{\\"password\\":\\"winter2019\\",\\"user\\":\\"sa\\"}"'],
    ["a password", "Password: Summer.2024"],
    ["a password", "Password: corr&ct-horse"],
    ["a password", "The password is: Tr0ub4dor&3"],
    ["a password", 'password    = "Tr0ub4dor&3"'],
    ["a password", 'password := "Tr0ub4dor&3"'],
    ["a password", "'password' => 'Tr0ub4dor&3',"],
    ["a password", '{"token":"none","password":"winter2019"}'],
    ["a key or token", `{"password":"","apiKey":"${RANDOM}"}`],
    ["a password", 'curl -d "user=sa&password=winter2019" https://acme.io/login'],
    ["a password", "jdbc:postgresql://db.acme.io:5432/app?user=admin&password=Tr0ub4dor3"],
    ["a password", "mysql --user=root --password=winter2019 app"],
    ["a password", "DB_PASSWORD=hunter2"],
    ["a password", "PGPASSWORD='S3cret!' psql"],
    ["a password", "  db_password: S3cret!"],
    ["a key or token", `OPENAI\\_API\\_KEY = ${RANDOM}`],
    ["a key or token", `"accessToken": "${RANDOM}"`],
    ["a key or token", `{"token":"${RANDOM}","user":"sa"}`],
    ["a key or token", made("SENDGRID_API_KEY=S", "G.", RANDOM.slice(0, 22), ".", RANDOM)],
    ["a key or token", `DefaultEndpointsProtocol=https;AccountName=acme;AccountKey=${RANDOM}==;EndpointSuffix=core.acme.io`],
    ["a key or token", `curl -d "client_secret=${RANDOM}&grant_type=client_credentials" https://login.acme.io/token`],
    ["a key or token", `curl -H "Authorization: Bearer ${RANDOM}" https://api.acme.io`],
    ["a key or token", "API key: 0f8a61c2-93bd-4e57-a1c4-7d20e9b35f86"],
    ["a key or token", `curl "https://api.acme.io/v1?api_key=${RANDOM}"`],
    ["a password", "| Login: admin<br>Password: S3cret!<br>VPN first | Staging |"],
  ])("lists %s: %s", (kind, line) => {
    expect(what(line)).toBe(kind);
  });

  it.each([
    // What a secret is called, and something said of it.
    "Password: required",
    "Password: see the vault",
    "Password: 1Password",
    "Forgot password: helpdesk@docsworth.dev",
    "Error: password is incorrect!",
    "password: String!",
    "password: process.env.DB_PASS1!,",
    "if (password==confirmPassword)",
    "Authorization: Bearer <token>",
    "Your password must have 8 characters",
    "Passwords: rotate them every 90 days",
    "Token: expires after 30 minutes",
    "The token is OAuth2 only",
    "The password is base64 encoded",
    "the third part of `[cert, key, password]` 3-tuple",
    "tokenizer = AutoTokenizer.from_pretrained('acme/t5-base-model-v2')",
    "tokenizer: acme/t5-base-v2",
    "max_tokens: 4096",
    "Password: 2026-11-02 (changed)",
    "Password: step2",
    "secret: billing-service-credentials",
    "peer tokens: alice:tok1,bob:tok22",
    "password_reset_url: https://acme.io/reset/2024",
    // Where it's kept, or code that reads it.
    "password: ${DB_PASSWORD_1}",
    "password: $DB_PASS1",
    "password: {{ vault.db_pass1 }}",
    "password = os.environ['DB_PASS1']",
    "token: settings.github.token1",
    "password: config.db1",
    "apiKey: OPENAI_API_KEY_2",
    "password: /run/secrets/db1",
    "secret: https://vault.acme.io/ui/secrets/db1",
    "DB_SECRET=arn:aws:secretsmanager:eu-west-1:204857391746:secret:prod/db",
    "private key: config/keys/deploy_2024.pem",
    "WHERE Password = @Password",
    "db_password: !vault |",
    "jdbc:sqlserver://db.acme.io:1433;user=sa@acme;password={your_password_here}",
    "http://localhost:3000?email=ops@docsworth.dev",
    // Placeholders.
    "password: <your-password-1>",
    "password: \\<password1\\>",
    "password: your-password-1",
    "password: password123",
    "password: changeme1",
    "password: xxxx1234",
    "password: PLACEHOLDER1",
    "password: redacted1",
    "password: win****2019",
    "set PASSWORD=%DB_PASS1%",
    "api_key: put-16-characters-here",
    "password: ********",
    `token: ${RANDOM}...`,
    "API_KEY=1234567890abcdef1234567890abcdef",
    made("sk", "-or-v1-your-key-here-0000"),
    made("gh", "p_1234567890abcdefghijklmnopqrstuvwxyz"),
    made("AKIAIOSFODNN7", "EXAMPLE"),
    made("-----BEGIN ", "PRIVATE KEY-----\\n...\\n"),
    "postgres://postgres:postgres1@localhost:5432/app",
    "postgres://user:<password>@db/app",
    "https://x-access-token:token@github.com/acme/app",
    "amqp://app:secret@mq",
    "https://acme.io:8443/@platform",
    // A link that was shared lets people in by itself.
    `https://acme.zoom.us/j/99999999999?pwd=${RANDOM}`,
    `https://zoom.acme.io/meeting/9?password=0f8a61c2-93bd-4e57-a1c4-7d20e9b35f86`,
    `![a](https://cdn.acme.io/a.png?alt=media&token=0f8a61c2-93bd-4e57-a1c4-7d20e9b35f86)`,
    `<img src="https://cdn.acme.io/a(3).png?alt=media&#x26;token=0f8a61c2-93bd-4e57-a1c4-7d20e9b35f86">`,
    // Long and mixed, but called nothing.
    `https://docs.acme.io/d/${RANDOM}/edit`,
    "commit 3f1e0b7c9d2a4f6e8b0c1d3e5f7a9b2c4d6e8f01",
    // A login token that lets nobody in any more, by its own form and by its name.
    jwt({ exp: day("2026-11-01") }),
    `"token": "${jwt({ exp: day("2026-11-01") })}"`,
  ])("passes over %s", (line) => {
    expect(found(line)).toEqual([]);
  });

  it("finds a table's, under its header or beside it, whatever row it's in", () => {
    const text = [
      "| System | User | Password | API key |",
      "| --- | --- | --- | --- |",
      `| Staging | admin | Tr0ub4dor&3 | ${RANDOM} |`,
      "| Live | admin | 1Password | ask ops |",
      "| Test | admin | at 10.0.0.1 | - |",
      "| Old | admin1 | `a\\|b9!xyz` | - |",
      "",
      "| Password | Tr0ub4dor |",
      "| --- | --- |",
      "| User | admin1 |",
      "| System | User |",
      "",
      "| Service | Port | Host |",
      "| --- | --- | --- |",
      "| db | 5432 | db1.acme.io:8443 |",
      "",
      "| Name | Value |",
      "| --- | --- |",
      `| OPENAI_API_KEY | ${RANDOM} |`,
      "| REGION | us-east-1 |",
      "| **Password:** | Tr0ub4dor&3 |",
    ].join("\n");
    expect(found(text)).toEqual([
      { line: 3, what: "a password" },
      { line: 6, what: "a password" },
      { line: 8, what: "a password" },
      { line: 19, what: "a key or token" },
      { line: 21, what: "a password" },
    ]);
  });

  it("counts lines as an editor does, and never gives a value back", () => {
    const r = found(`a\r\npassword: Tr0ub4dor\rb\n\ntoken: ${RANDOM}\n`);
    expect(r).toEqual([
      { line: 2, what: "a password" },
      { line: 5, what: "a key or token" },
    ]);
  });

  it("reads a long line made to be slow about as fast as prose", () => {
    const fill = (piece: string, size = 256 * 1024) => piece.repeat(Math.ceil(size / piece.length)).slice(0, size);
    const hostile = ["token=", "&a token=1 ", "password ", "?token=", "-eyJ", ".eyJhbGciOiJI", "://a:", "sk-", "xoxb-", '"', "`'", "|", "|password", "a.", "_A", "\\", "<br>", "password: \"'`", "-----BEGIN ", "%", "https://a?", "https://a?b&", "://a:b@"];
    // And as one value, which is read by more rules; shorter, so that a slow one fails here and doesn't hang.
    const values = ["a.", "_A", "%", "-a", "'", ")", "@a", "!", "=", "/", ";", ";a", "&a="].map((piece) => `password: a${fill(piece, 32 * 1024)}b `);
    const lines = [...hostile.map((piece) => fill(piece)), ...values];
    const times = bestInTurns((t) => found(t), [fill("the quick brown fox jumps over it. "), ...lines] as [string, ...string[]]);
    lines.forEach((line, i) => expect(times[i + 1]!, line.slice(0, 24)).toBeLessThan(Math.max(250, 10 * times[0]!)));
  });
});
