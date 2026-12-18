# Contributing to FlowFi

Thank you for your interest in contributing to **FlowFi**

FlowFi is a DeFi payment streaming protocol built on Stellar using Soroban smart contracts. This guide explains how to set up your local development environment and contribute effectively.

Please read this document carefully before opening a Pull Request.
//
## Getting Help & Asking Questions

Have questions before contributing? We've got you covered!

- **Questions about using FlowFi?** → Start a discussion in [GitHub Discussions - Q&A](https://github.com/LabsCrypt/flowfi/discussions/categories/q-a)
- **Found a bug?** → [Open an Issue](https://github.com/LabsCrypt/flowfi/issues)
- **Want to suggest a feature?** → [Start a Discussion - Ideas](https://github.com/LabsCrypt/flowfi/discussions/categories/ideas)
- **Need help setting up?** → Check [Local Development Setup](#local-development-setup) or ask in Discussions

### Issues vs Discussions

**Open an Issue if:**

- You found a bug 🐛
- You want to work on a concrete feature or task ✨
- There's a documentation problem 📝

**Start a Discussion if:**

- You have a question ❓
- You want to propose and discuss a feature 💡
- You're sharing a project or use case 🎪

See our [Discussions Guide](DISCUSSIONS.md) for more details.

---

## Table of Contents

- [Getting Help & Asking Questions](#getting-help--asking-questions)
- [Project Overview](#project-overview)
- [Local Development Setup](#local-development-setup)
- [Branching Strategy](#branching-strategy)
- [Commit Guidelines & Hooks](#commit-guidelines--hooks)
- [Pull Request Process](#pull-request-process)
- [Security](#security)
- [Code of Conduct](#code-of-conduct)

---

## Project Overview

FlowFi is structured as a monorepo:

```
flowfi/
├── backend/      # Express.js + TypeScript backend
├── contracts/    # Soroban smart contracts (Rust)
├── frontend/     # Next.js + Tailwind CSS frontend
```

Technologies used:

- **Frontend**: Next.js + TypeScript + Tailwind CSS
- **Backend**: Express.js + TypeScript
- **Smart Contracts**: Rust + Soroban
- **Database**: PostgreSQL
- **Containerization**: Docker & Docker Compose

---

# Local Development Setup

## Fork & Clone the Repository

Fork & Clone the Repository

First, fork the repository on GitHub.

Then clone your fork locally:

```bash
git clone https://github.com/YOUR-USERNAME/flowfi.git
cd flowfi
```

## Prerequisites

Make sure you have the following installed:

- Node.js 22 (`^22.22.1`) — the version is pinned in `.nvmrc` and enforced via `engines` + `engine-strict`; run `nvm use` in the repo root
- npm
- Rust & Cargo
- Docker & Docker Compose
- (Optional) Stellar CLI

---

## Option 1: Docker (Recommended)

The fastest way to run the full stack locally:

```bash
docker compose up --build
```

This starts six services:

| Service | Host port | Purpose |
| --- | --- | --- |
| `postgres` | `5433` | PostgreSQL 16 database |
| `pgbouncer` | `6432` | Transaction-pooling proxy in front of Postgres; the backend connects through it |
| `redis` | `6379` | SSE pub/sub fan-out and shared rate-limit state |
| `mock-soroban-rpc` | `8000` | Local JSON-RPC stub returning well-formed Soroban responses, so the indexer and simulation endpoints work without a live testnet |
| `backend` | `3001` | Backend API (runs with `SANDBOX_MODE_ENABLED=true` against the mock RPC) |
| `frontend` | `3000` | Next.js frontend, built and run in production mode |

Make sure these host ports are free before starting, or remap them in `docker-compose.yml`.

**Minimal invocation** — if you only need the API (for example, you run the frontend with `npm run dev`), start just the backend. Compose also starts the services it depends on (`postgres`, `pgbouncer`, `redis`, `mock-soroban-rpc`), but skips the frontend:

```bash
docker compose up --build backend
```

For a database only (e.g. running the backend directly on your machine):

```bash
docker compose up -d postgres
```

To run in detached mode:

```bash
docker compose up -d --build
```

To stop services:

```bash
docker compose down
```

To reset the database:

```bash
docker compose down -v
```

---

## Option 2: Manual Setup

### Backend Setup

1. **Install Dependencies**

```bash
cd backend
npm ci --prefix ..
```

2. **Set Up Database**

The backend uses PostgreSQL. You can either:

- Use Docker Compose (recommended): `docker compose up postgres -d`
- Or set up PostgreSQL locally and configure `DATABASE_URL` in your `.env` file

3. **Run Database Migrations**

```bash
npm run prisma:generate
npm run prisma:deploy   # prisma migrate deploy: replays committed migrations on a fresh DB
```

This is the same sequence CI uses (`prisma generate` then `prisma migrate deploy`). Use `npm run prisma:migrate` (`prisma migrate dev`) only when you are authoring a new migration after changing `schema.prisma`.

4. **Start Development Server**

```bash
npm run dev
```

Backend runs on: `http://localhost:3001`

**Available Backend Scripts:**

- `npm run dev` - Start development server with hot reload
- `npm run build` - Build TypeScript to JavaScript
- `npm run start` - Start production server
- `npm run test` - Run test suite
- `npm run prisma:generate` - Generate Prisma client
- `npm run prisma:deploy` - Apply committed migrations (bootstrap a fresh database)
- `npm run prisma:migrate` - Create a new migration during development (`prisma migrate dev`)
- `npm run prisma:studio` - Open Prisma Studio (database GUI)

**Backend API Documentation:**

- Swagger UI: `http://localhost:3001/api-docs`
- OpenAPI Spec: `http://localhost:3001/api-docs.json`

---

### Frontend Setup

1. **Install Dependencies**

```bash
cd frontend
npm ci --prefix ..
```

2. **Start Development Server**

```bash
npm run dev
```

Frontend runs on: `http://localhost:3000`

**Available Frontend Scripts:**

- `npm run dev` - Start Next.js development server
- `npm run build` - Build for production
- `npm run start` - Start production server
- `npm run lint` - Run ESLint

**Environment Variables:**
Copy [`frontend/.env.example`](frontend/.env.example) to `frontend/.env.local` and adjust as needed. The `.env.example` file documents every `NEXT_PUBLIC_*` variable the application reads, with sensible testnet defaults.

---

### Smart Contracts Setup

1. **Install Rust Toolchain**

Make sure you have Rust and Cargo installed. If not:

```bash
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
```

2. **Install the Stellar CLI** (if not already installed)

```bash
cargo install --locked stellar-cli
```

This installs the `stellar` binary used throughout the repo (`stellar contract optimize/deploy/invoke` in the README and `scripts/deploy.sh`). The older `soroban-cli` crate and its `soroban` command are superseded — if you have them installed, switch to `stellar`. See [stellar/stellar-cli](https://github.com/stellar/stellar-cli) for prebuilt binaries and other install options.

3. **Build Contracts**

```bash
cd contracts
cargo build --target wasm32-unknown-unknown --release
```

The compiled WASM files will be in `target/wasm32-unknown-unknown/release/`.

**Contract Development:**

- Contract source: `contracts/stream_contract/src/lib.rs`
- Tests: `contracts/stream_contract/src/test.rs`
- Build target: `wasm32-unknown-unknown`

---

## Development Scripts & Tools

### Root-Level Scripts

From the repository root:

```bash
# Verify security setup
npm run verify-security
```

### Docker Compose Commands

```bash
# Start all services
docker compose up --build

# Start in detached mode
docker compose up -d --build

# View logs
docker compose logs -f

# Stop services
docker compose down

# Reset database (removes volumes)
docker compose down -v
```

---

## CI/CD Workflows

This repository uses GitHub Actions for continuous integration. Workflows are located in `.github/workflows/`.

### Available Workflows

- **Security Checks** (`.github/workflows/security.yml`)
  - Runs on: push to `main`/`develop`, pull requests, and weekly schedule
  - Performs:
    - Dependency vulnerability scanning (`npm audit`)
    - CodeQL analysis for JavaScript/TypeScript
  - View workflow: [Security Checks](.github/workflows/security.yml)

- **CI** (`.github/workflows/ci.yml`)
  - Runs on: push to `main`/`develop` and pull requests
  - Performs:
    - Frontend: lint, tests, and build
    - Backend: prisma generation, build, OpenAPI drift check, and tests
    - Soroban Contracts: build (wasm) and tests
  - View workflow: [CI](.github/workflows/ci.yml)

### API Types Drift Check

The frontend's hand-written contract types in
`frontend/src/lib/api-types.ts` are mirrored by a machine-generated snapshot,
`frontend/src/lib/api-types.generated.ts`. CI keeps the two in sync so a
frontend build can never silently disagree with the backend's real response
shape:

1. The backend exports the committed spec: `cd backend && npm run codegen:openapi`
   (writes `backend/swagger/flowfi.openapi.json`).
2. The frontend regenerates the types from that spec:
   `cd frontend && npm run codegen:api-types`.
3. CI runs `git diff --exit-code` over both artifacts. Any uncommitted change
   means the spec or the generated types drifted and the job fails.

When you change a backend response shape or route annotation, run both commands
above and commit the updated `flowfi.openapi.json` and `api-types.generated.ts`
alongside your change. If a change would alter the shape consumed by the
frontend, update `api-types.ts` and its call sites by hand too.

### Running CI Checks Locally

Before pushing, ensure your changes pass all the same checks that run in GitHub Actions.

#### 1. Frontend Checks
```bash
cd frontend
npm run lint    # Runs ESLint
npm run build   # Verifies the build
```

#### 2. Backend Checks
```bash
cd backend
npm run prisma:generate  # Ensure Prisma client is up to date
npm run build           # Verifies TypeScript compilation
npm run test            # Runs backend vitest suite
```
*Note: Backend tests require a running PostgreSQL instance and `DATABASE_URL` environment variable.*

Response-shape changes must also pass the OpenAPI drift check:

```bash
cd backend && npm run codegen:openapi
cd ../frontend && npm run codegen:api-types
cd .. && git diff --exit-code -- backend/swagger/flowfi.openapi.json frontend/src/lib/api-types.generated.ts
```

#### 3. Smart Contract Checks
```bash
cd contracts
cargo build --target wasm32-unknown-unknown --release  # Verifies contract build
cargo test                                            # Runs contract tests
```

#### 4. Security Verification
```bash
# From the repository root
npm run verify-security
```


---

# Branching Strategy

❌ Do NOT commit directly to `main`
✅ Always create a feature branch

## Branch Naming Convention

| Type     | Format                       | Example                       |
| -------- | ---------------------------- | ----------------------------- |
| Feature  | `feature/short-description`  | `feature/add-stream-cancel`   |
| Bug Fix  | `fix/short-description`      | `fix/dashboard-loading-error` |
| Refactor | `refactor/short-description` | `refactor/api-service-layer`  |
| Docs     | `docs/short-description`     | `docs/update-contributing`    |
| Infra    | `infra/short-description`    | `infra/docker-improvement`    |

## Create a Branch

```bash
git checkout -b feature/your-feature-name
```

Keep branch names short and descriptive.

---

# Commit Guidelines & Hooks

This repository uses **Husky** for commit hooks, with **lint-staged** running checks
only against the files you staged:

| Staged files | Check |
| --- | --- |
| `frontend/**/*.{ts,tsx,js,jsx}` | ESLint |
| `contracts/**/*.rs` | `cargo fmt --check` + `cargo clippy -D warnings` |

Rust checks are skipped automatically when Cargo is not installed, so a
JavaScript-only contributor is never blocked. Install a Rust toolchain
(`rustup`) to have them enforced locally before CI does.

Before committing, ensure:

- Code compiles
- Lint passes
- No broken builds

## Commit Message Format

We follow a conventional style:

```
type(scope): short description
```

### Examples

```
feat(frontend): add wallet balance card
fix(backed): resolve stream validation bug
refactor(contracts): simplify transfer logic
docs: update setup instructions
```

## Commit Rules

- Use present tense ("add", not "added")
- Keep subject under ~72 characters
- Make atomic commits (one logical change per commit)
- Avoid vague messages like "update stuff"

---

# Pull Request Process

## Sync with Main

Before opening a PR:

```bash
git checkout main
git pull origin main
git checkout your-branch
git rebase main
```

Resolve conflicts locally if any.

---

## Push Your Branch

```bash
git push origin your-branch-name
```

---

## 3 Open a Pull Request

When opening your PR:

- Provide a clear title
- Add a detailed description
- Link related issues (e.g., `Closes #45`)
- Add screenshots for UI changes
- Explain why the change is needed

---

## PR Requirements

Your PR must:

- Build successfully
- Pass lint checks
- Follow commit conventions
- Be properly described
- Stay focused (avoid large unrelated changes)

**PR checklist**

- [ ] Frontend lint, tests, and build pass (`cd frontend && npm run lint && npm run test && npm run build`)
- [ ] Backend build and tests pass (`cd backend && npm run build && npm run test`)
- [ ] Contract build, `cargo fmt`, `cargo clippy`, and tests pass (`cd contracts`)
- [ ] If you touched a backend response shape or route annotations, the OpenAPI drift check is clean (`npm run codegen:openapi` in `backend/`, then `npm run codegen:api-types` in `frontend/`, then `git diff --exit-code`) and the regenerated `flowfi.openapi.json` / `api-types.generated.ts` are committed
- [ ] Related issues are linked with `Closes #NNN`

---

## Code Review

Maintainers may:

- Request changes
- Ask clarifying questions
- Suggest improvements

Please respond respectfully and update your branch as requested.

---

# 🔒 Security

If you discover a security vulnerability, please do **NOT** open a public issue. Instead, follow our responsible disclosure process outlined in our [Security Policy](SECURITY.md).

Security vulnerabilities should be reported privately to allow us to address them before public disclosure.

---

# 📜 Code of Conduct

This project follows a Code of Conduct to ensure a welcoming and inclusive community.

Please read and follow our Code of Conduct before contributing:

**[CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md)**

Be respectful.
Be collaborative.
Be constructive.

---



---

# 🤝 Contributor Badges

This project uses the [all-contributors](https://github.com/all-contributors/all-contributors) specification to recognize contributors.

## Triggering the Bot

After your pull request is merged or closed, comment on the merged PR or issue:

```
@all-contributors please add @<your-username> for code
```

The bot will add your profile to the Contributors table in the root `README.md`.

## Adding Sub-Package READMEs

Currently, only the root `README.md` has a Contributors section. If you add a Contributors section to a sub-package README (e.g., `backend/README.md`, `frontend/README.md`, `contracts/README.md`), update `.all-contributorsrc` in the repo root to include the additional path:

```json
"files": [
  "README.md",
  "backend/README.md"
]
```

## Available Contribution Types

- `code` — Code contributions
- `doc` — Documentation
- `design` — Design
- `bug` — Bug reports
- `review` — Pull Request reviews
- `test` — Testing
- `infra` — Infrastructure / DevOps
- `ideas` — Ideas & planning


# Final Notes

- Contributions of all sizes are welcome
- Documentation improvements are valuable
- Ask questions in Issues if unsure
- Keep PRs small and manageable

Thank you for helping improve FlowFi 💙
