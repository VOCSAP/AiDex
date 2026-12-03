# Posture securite du fork

Resume dans `.claude/CLAUDE.md`. Instantane date du 2026-08-10.

Etat releve apres `npm install` sur upstream 2.3.0 (Node 22.11.0, npm 11.15.0) le 2026-08-10 :
- **15 vulnerabilites en dependances de production** : 1 critical, 10 high, 4 moderate (`npm audit --omit=dev`)
- 19 au total en comptant les devDependencies
- Critical : `simple-git` (RCE / bypass option-parsing)
- High notables : `ws`, `@modelcontextprotocol/sdk`, `@hono/node-server`, `path-to-regexp`, `minimatch` / `brace-expansion`, `fast-uri`, `sharp` et `@xenova/transformers` (qui en depend)
- Warnings deprecated transitifs toujours presents : `glob@7.2.3` (x3), `inflight`, `prebuild-install`

Aucun n'est une dependance directe du fork -- ce sont les transitifs d'upstream. Le chiffre a monte de 4 (releve 2.1.2 du 2026-05-21) a 15 parce que 2.2.x/2.3.0 ont elargi l'arbre de dependances, pas a cause d'un patch local.

Le seul `overrides` du fork est `protobufjs: ^7.5.8`. Il force protobufjs 7.6.5 sur `onnx-proto@4.0.4`, qui declare pourtant `^6.8.8` : violation semver majeure assumee, chemin embeddings uniquement. **Verifie fonctionnel le 2026-08-10** (embedding jina-code, vecteur 768 dims non degenere). A re-tester apres chaque refresh de dependances.

Hardening candidat (npm audit fix sur `ws`/`simple-git`, overrides `glob`/`rimraf`/`minimatch`, veille CVE tree-sitter/better-sqlite3) pas urgent, aucun warning ne casse le build : a traiter en session dediee, jamais pendant un fix fonctionnel ni un merge upstream.
