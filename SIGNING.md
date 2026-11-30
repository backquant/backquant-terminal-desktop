# Signing and releasing

The release workflow (`.github/workflows/release.yml`) builds every release into a **draft** release, and checks that
the draft has every file the apps need. Publishing is a separate, manual step. Signing is optional per platform:
without the secrets below, that platform is built unsigned, as releases up to 0.3.6 were.

**Secrets never go in this repository.** They live only in the GitHub environment `release`, whose jobs wait for a
required reviewer's approval before they can read a secret. Pull requests run `test.yml`, which has no secrets and a
read-only token.

## 1. The `release` environment

1. **Create the environment.** In GitHub, open **Settings > Environments > New environment** and name it `release`.
2. **Require a reviewer.** Under **Required reviewers**, add the maintainers who approve releases.
3. **Limit it to release tags.** Under **Deployment branches and tags**, choose **Selected branches and tags** and add a
   **tag** rule `v*.*.*`.
4. **Protect the tags.** Under **Settings > Rules > Rulesets**, make a new tag ruleset:
   - target pattern `v*`;
   - restrict creations, updates and deletions;
   - put the maintainers in the bypass list.

## 2. macOS: Developer ID and notarisation

**Signing gives:** no "Open Anyway" step on first launch, self-updating on macOS (as on Windows), and an app macOS
treats as known.

**You need:** an Apple Developer Program membership. Only its **Account Holder** can create a Developer ID
certificate.

1. **Note the Team ID.** It is under **Membership details** at <https://developer.apple.com/account> (10 characters, not
   secret).
2. **Make a certificate request.** On a Mac, open **Keychain Access > Certificate Assistant > Request a Certificate From
   a Certificate Authority**, choose **Saved to disk**, then **Continue**.
3. **Create the certificate.**
   - At <https://developer.apple.com/account/resources/certificates/add>, choose **Developer ID Application**, profile
     type **G2 Sub-CA**.
   - Upload the request from step 2.
   - Download the `.cer` and open it to add it to the login keychain.
   - Xcode > Settings > Accounts > Manage Certificates does steps 2 and 3 in one go.
4. **Export it with its key.** In Keychain Access, open **login > My Certificates**. Export
   **Developer ID Application: <name> (<Team ID>)** as `DeveloperID.p12`, with a strong password.
5. **Make a notarisation key.**
   - At <https://appstoreconnect.apple.com>, open **Users and Access > Integrations > App Store Connect API > Team Keys**.
   - Generate a key with the role **Developer**.
   - Download the `.p8` file; it can be downloaded only once.
   - Note its **Key ID** and the **Issuer ID**.
6. **Add the environment secrets** (**Settings > Environments > release > Environment secrets**):

   | Secret | Value |
   |---|---|
   | `MAC_CERT_P12_BASE64` | `base64 -i DeveloperID.p12` |
   | `MAC_CERT_PASSWORD` | the `.p12` password |
   | `APPLE_API_KEY_P8` | the full text of the `.p8` file |
   | `APPLE_API_KEY_ID` | the Key ID |
   | `APPLE_API_ISSUER` | the Issuer ID |

7. **Clean up.** Keep the `.p12`, its password and the `.p8` in a password manager, and delete any other copies.

The certificate is valid for five years. Installs of an unsigned version update to the first signed release by
downloading it once. From then on, macOS installs update themselves.

## 3. Windows: Azure Trusted Signing (optional)

**Signing gives:** no "Windows protected your PC" prompt, and updates check that each installer comes from the same
publisher.

1. **Check eligibility.** Trusted Signing (also named Artifact Signing) is open to organisations in some countries
   only: see <https://learn.microsoft.com/azure/trusted-signing/>. Where it is not available, a code-signing
   certificate on a cloud HSM is the alternative. That needs different wiring.
2. **Create the account.** In Azure, create a **Trusted Signing account** and note its regional endpoint (for example
   `https://eus.codesigning.azure.net/`).
3. **Validate the identity.** Complete **Identity validation > Public Trust > Organization**.
4. **Create a certificate profile.** Make a **Certificate profile** of type **Public Trust**. Note its name and its
   subject name (CN); the CN is the publisher name.
5. **Register an app.**
   - In **Microsoft Entra ID > App registrations**, register an app for signing.
   - Create a client secret.
   - Note the tenant ID, the client ID and the secret.
6. **Grant the signing role.** On the Trusted Signing account, give that app the role
   **Trusted Signing Certificate Profile Signer**.
7. **Add the values to the `release` environment.**
   - Secrets: `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`.
   - Variables:
     - `AZURE_SIGN_ENDPOINT`;
     - `AZURE_SIGN_ACCOUNT`;
     - `AZURE_SIGN_PROFILE`;
     - `AZURE_PUBLISHER_NAME` (the CN, exactly).

A partial setup fails the build rather than producing an unsigned installer.

## 4. Releasing

1. **Set the version.** Change `version` in `package.json` on `main`.
2. **Tag that commit on `main`.**
   ```
   git tag vX.Y.Z && git push origin vX.Y.Z
   ```
3. **Approve the build.**
   - The **Release** workflow checks that the tag is on `main` and matches `package.json`, then creates the draft.
   - Once the macOS and Windows jobs are approved, they build that exact commit, sign where set up, and attach their
     files.
   - The **check** job fails if any file is missing.
4. **Check the draft.** Install the draft's builds on macOS and Windows.
5. **Publish.** Write the notes, then publish. At first only `ROLLOUT_PERCENT` of installs (a repository variable,
   default 20) are offered the update.
6. **Raise the rollout.** For example, to 100 (macOS: the same with `latest-mac.yml`):
   ```
   gh release download vX.Y.Z -p latest.yml
   node build/release-check.mjs stage latest.yml 100
   gh release upload vX.Y.Z latest.yml --clobber
   ```
7. **Withdraw a version.**
   - List it in `release-policy.json` on `main`, for example
     `{"blocked": ["X.Y.Z"], "minimum": "0.0.0", "message": "Install X.Y.W: it fixes ..."}`.
   - Installs read the file at start and every 6 hours, and tell the user to update.
   - Then release the fix as a new version.
