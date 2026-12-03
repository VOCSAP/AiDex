# Architecture : arbre detaille

Vue reduite dans `.claude/CLAUDE.md`. Arbre detaille ci-dessous, complete avec `src/daemon/` et `relay/`.

```
src/
├── index.ts              # Entry point (MCP + CLI)
├── server/
│   ├── mcp-server.ts     # MCP protocol
│   └── tools.ts          # Tool handlers
├── commands/             # Tool implementations
│   ├── init.ts, query.ts, signature.ts, update.ts
│   ├── summary.ts, link.ts, scan.ts, files.ts
│   ├── session.ts, note.ts, task.ts, log.ts
│   ├── screenshot/              # Platform screenshots
│   └── global/                  # Global Search
│       ├── global-init.ts       # Scan + bulk index
│       ├── global-query.ts      # ATTACH DATABASE queries
│       ├── global-signatures.ts # Symbol search
│       ├── global-status.ts     # Project overview
│       └── global-refresh.ts    # Stats refresh
├── daemon/                      # Daemon partage (un par build)
│   ├── main.ts           # Point d'entree `daemon run`, sequence d'arret
│   ├── server.ts         # Serveur de sessions, poignee de main, CONTROL, retrait
│   ├── session.ts, router.ts, routes.ts, protocol.ts  # Sessions, voies, trames
│   ├── pool.ts, executor.ts, worker.ts  # Pool de workers et executeurs
│   ├── model-manager.ts, model-worker.ts, remote-embedder.ts  # Modeles d'embeddings
│   ├── state-file.ts     # Fichier d'etat ~/.aidex/daemon/<racine8>.json, relecture
│   ├── build-watch.ts    # Identifiant de build (build/.build-id)
│   ├── control.ts        # CLI `daemon status|stop|restart`
│   └── auth.ts           # Cle d'authentification
├── cli/                         # run-tool.ts, tool-args.ts (outils MCP en CLI)
├── coverage/, llm/, relations/, utils/
├── embeddings/                  # Semantic search subsystem
│   ├── index.ts          # Public API (lazy-loading stub)
│   ├── pipeline.ts       # Real impl, instantiated on enable()
│   ├── embedder.ts       # Transformers.js wrapper (ONNX)
│   ├── model-registry.ts # jina-code / nomic-text / bge-small
│   ├── chunker*.ts       # 3-tier chunking (code/docs/workspace)
│   ├── search.ts         # vec0 KNN + RRF hybrid
│   ├── store.ts          # SQLite schema migration
│   └── schema.sql        # embeddings table + projects columns
├── loghub/                      # Log Hub + Dashboard
│   ├── log-types.ts       # Shared types
│   ├── log-buffer.ts      # Ring buffer (FIFO)
│   ├── panel-types.ts     # Widget types (label/progress/gauge/plot/slider/number/toggle/button)
│   ├── panel-store.ts     # Etat des slots du dashboard
│   ├── control-store.ts   # Back-channel { id: value }
│   └── log-server.ts      # HTTP server singleton (port 3335)
├── viewer/
│   ├── server.ts         # Interactive viewer (port 3333)
│   └── progress.ts       # SSE progress UI (port 3334)
├── db/
│   ├── database.ts       # SQLite (WAL)
│   ├── queries.ts        # Prepared statements
│   ├── schema.sql        # Project DB schema
│   └── global-database.ts # ~/.aidex/global.db
└── parser/
    ├── tree-sitter.ts    # Parser (1 MB buffer)
    ├── extractor.ts      # Identifiers + signatures
    └── languages/        # Per-language keyword filters (14 langages)

relay/                           # Relais Rust par session (Cargo)
├── Cargo.toml
├── src/                  # main.rs, lib.rs, launch.rs, bridge.rs, fallback.rs, frame.rs, auth.rs, paths.rs, proc.rs, open.rs, winacl.rs
├── tests/
└── target/release/aidex-relay(.exe)   # Binaire declare dans la config MCP
```
