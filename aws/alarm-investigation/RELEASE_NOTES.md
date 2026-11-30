## 2026.11.29.1

**Changed:** Bump @aws-sdk/* 3.1173.0 → 3.1179.0 (3 packages)

## 2026.11.20.1

**Changed:** Bump @aws-sdk/* 3.1164.0 → 3.1173.0 (3 packages)

## 2026.11.10.1

**Changed:** Bump @aws-sdk/* 3.1139.0 → 3.1164.0 (3 packages)

## 2026.11.03.1

**Changed:** Bump zod 4.6.5 → 4.6.7

## 2026.10.21.1

**Changed:** Documentation only: the README and registry description no longer list environment
variables or a static shared-credentials file as a way to supply AWS
credentials. They now recommend AWS SSO or a named profile
(`aws sso login --profile <name>`, then `--global-arg profile=<name>`), or an
IAM role attached to where swamp runs. Credential resolution is unchanged: the
model still uses the AWS SDK default credential chain when `profile` is unset.

**Upgrade note:** No code, schema, or behavioral changes. The model version
moves to 2026.10.21.1 with an identity upgrade.
