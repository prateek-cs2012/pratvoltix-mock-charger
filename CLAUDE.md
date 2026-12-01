# CLAUDE.md: pratvoltix-mock-charger (PratVoltix OCPP Lab)

Draft, 1 Dec 2026. Written from the box clone at `origin/main` `4fa2139` (3 Nov). Its remote is **GitHub** `prateek-cs2012/pratvoltix-mock-charger`. Prateek's Mac checkout is `/Users/prateektiwari/pratnology/pratvoltix-mock-charger`. The Plane project is **MOCK**. Spell it **PratVoltix**, and give all times in **IST**.

## What this is
A TypeScript pnpm monorepo for exercising OCPP 1.6 charge points:
- `apps/api` is the headless CSMS, catalog, run and report API (:18080).
- `apps/web` is the Angular lab UI (:14200).
- `apps/cli` is the CLI.
- `apps/mock-charger` is the charge point CP001.
- `packages/{ocpp,test-runner,test-cases,test-reporting,simulator-control}` hold the shared code.

MongoDB runs on :27017. The 1.6 and 2.0.1 framing is shared. The catalog and the mock station speak 1.6. This is a lab stack, so **never expose it publicly**.

## Commands (Node >= 22, pnpm 9.15.4)
```bash
pnpm install
pnpm test          # builds the shared packages, then runs every package's tests
pnpm build
docker compose up mongo -d
pnpm dev:api; pnpm dev:web; pnpm dev:mock
pnpm lab -- catalog list
pnpm lab -- run --station CP001 --suite smoke --wait
pnpm ci:smoke      # smoke suite → artifacts/ocpp
pnpm deploy        # docker compose up --build -d (LOCAL lab only)
```
The ports default to values that don't clash with the CSMS gateway (8080) or csms-web (4200). Copy `.env.example` to change them.

## Workflow
- The same rules as the Bitbucket repos apply. Work on a feature branch and open a PR. The PR needs a green run, a CTO review and Prateek's go before it merges (squash). Use `--force-with-lease` only on your own branch.
- Whether GitHub branch protection is set on `main` is **[unverified]**. Assume it isn't, so the hook and settings deny list are the guard.
- The catalog docs are `docs/catalog.md` and `docs/supported-features.md`. Add a case together with its tests.

## Do
- Keep the mock realistic: MeterValues in Wh/kWh with the correct `unitOfMeasure`. Use it to reproduce CSMS billing edge cases (missing meterStart, unknown units, bad timestamps, regressed registers).

## Don't
- Don't push to `main`, change repo settings, or point the lab at QA or demo CSMS endpoints without Prateek's go.
- Don't commit `.env` files or tokens, and don't post comments or messages anywhere without Prateek's own-words go.
