# World Jigsaw

A shared daily jigsaw puzzle: five moves per anonymous player, live previews, Undo,
Confirm, and short live chat. The local game works; public release is unfinished.

## Start here

Use the Node and pnpm versions pinned in `.nvmrc` and `package.json`, JDK 21,
and Docker with Compose. Run commands from this repository unless a step says otherwise.

```sh
pnpm install --frozen-lockfile
docker compose up -d postgres chat-postgres
```

Then follow [Development](docs/DEVELOPMENT.md#start-the-game) to create today's board
and start the game, chat, and web app. Open **http://127.0.0.1:5173**.
This creates a local development installation; it does not restore another computer's data.

## Continue development

| Need                                                | Read                                 |
| --------------------------------------------------- | ------------------------------------ |
| Setup, daily boards, checks, troubleshooting        | [Development](docs/DEVELOPMENT.md)   |
| Code map, game rules, API and data flow             | [Architecture](docs/ARCHITECTURE.md) |
| Containers, local HTTPS, maintenance and deployment | [Operations](docs/OPERATIONS.md)     |
| Remaining work and approved product decisions       | [Plan](docs/PLAN.md)                 |

Start with the part you are changing. Schemas, migrations, source and tests define the
implementation. Historical reviews and superseded designs remain in Git history.

```sh
pnpm typecheck
pnpm lint
pnpm test
pnpm build
```

Java and browser integration checks are listed in [Development](docs/DEVELOPMENT.md#checks).
Use disposable databases for tests. Keep saved data, credentials and certificates outside Git.
Do not delete database volumes or expose the local services publicly.

Software: [MIT](LICENSE). Artwork has separate provenance; the original landscape is bundled,
while the [legacy image notice](apps/web/public/hoi-an-generated.NOTICE.md) still applies to that asset.
