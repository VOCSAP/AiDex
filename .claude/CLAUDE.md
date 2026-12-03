# AiDex -- CLAUDE.md

Serveur MCP de code-indexing persistant. Donne aux assistants IA (Claude Code, Claude Desktop, etc.) un acces structure a la codebase, plus rapide et precis que `Grep` / `Glob`.

> Les elements propres a un poste (chemins absolus, versions installees, corpus locaux, notes privees au fork) ne vivent PAS ici : ils sont dans `.claude/CLAUDE.local.md`, gitignore. Ne rien y reintroduire.

## Fork VOCSAP

Ce repo est un fork local `VOCSAP/AiDex`, base sur `CSCSoftware/AiDex`. Voir `git remote -v` :
- `origin` : `VOCSAP/AiDex` (publique du fork)
- `upstream` : `CSCSoftware/AiDex` (auteur d'origine, suivi pour pull les nouvelles features)

Patches locaux versionnes sur la branche `local-patches`. Notes de developpement privees au fork sous `docs/dev-notes/` (exclus de git via `.gitignore` -- commit `f2ad5bf`).

## Doctrine de developpement

Cette section arbitre TOUTE decision de feature sur AiDex. La lire avant d'ouvrir,
d'instruire ou d'implementer une carte de roadmap.

### Pourquoi AiDex existe

AiDex existe pour reduire fortement la consommation de TOKENS des agents. Ce n'est pas
un outil pour humain, et ce n'est pas d'abord un outil de confort de lecture. La valeur
livree est la substitution : un appel `aidex_query` ou `aidex_signature` remplace une
sequence `Grep` puis `Read` qui aurait deverse des fichiers entiers dans le contexte de
l'agent. Plus rapide est un effet secondaire ; moins cher est le but.

**Pour qui.** Upstream est un projet public ; ce depot est un fork que l'operateur
customise POUR SA PROPRE STATION. D'autres peuvent l'utiliser, ils ne sont pas la cible.
Consequence : une calibration ou une mesure faite sur le corpus local d'une machine est
legitime et suffisante. Ne pas exiger qu'un resultat generalise cross-utilisateurs, ne
pas ajouter de complexite pour couvrir des profils d'usage hypothetiques. Le caractere
mono-machine d'un corpus se mentionne une fois comme limite, jamais comme obstacle.

**Unite de jugement : le NOMBRE DE LIGNES DE SORTIE rendues a l'agent.** Pas le nombre
d'items indexes, pas le nombre de matchs, pas la couverture de l'index. `aidex_query`
plafonne deja sa sortie a 100 lignes et l'annonce (`Found 629 match(es) ... [showing
first 100]`). Le cout d'un appel est donc BORNE ; ce qui varie est la densite utile sous
le plafond.

Consequence directe, contre-intuitive et deja verifiee plusieurs fois : **indexer plus
n'est pas ameliorer**. Ajouter des items qui ne rendent aucune requete nouvellement
satisfaite degrade l'outil, parce que ces items concurrencent les bons sous un plafond
fixe et polluent le mode `contains`.

### Comment juger une feature candidate

Quatre questions, dans cet ordre. Un `non` a la premiere ou a la deuxieme suffit a
fermer la piste.

1. **Supprime-t-elle un `grep` que l'agent devait lancer ?** Ou augmente-t-elle la
   densite utile sous le plafond de 100 lignes ? Si elle ne fait ni l'un ni l'autre,
   elle ne vaut rien, quel que soit le nombre d'items qu'elle ajoute.
2. **Le besoin est-il MESURE, ou seulement plausible ?** Ce projet a paye un revert
   complet pour une feature ajoutee sans besoin mesure (prefilter trigramme, `7d29e98`
   puis `bd76216`).
3. **Le residu vise est-il du signal ou du bruit ?** Mesurer avant de coder, sur un
   corpus reel, avec un echantillon aleatoire lu verbatim.
4. **Le defaut choisi sera-t-il fige dans la surface MCP ?** Si oui, il doit etre
   calibre sur des requetes reellement emises, pas sur des exemples ecrits a la main.

### Discipline de mesure

Recits dates, chiffres et episodes : `docs/doctrine/measurement-lessons.md`.

- **Mesurer avant de prescrire, y compris ses propres intuitions.** Invalider sa propre recommandation est le resultat attendu, pas un echec.
- **Etiqueter chaque affirmation MESURE / DEDUIT / SUPPOSE.** Une affirmation MESURE s'accompagne de sa commande et de la ligne de sortie decisive ; une affirmation nue se renvoie a qui tient le contexte.
- **Verifier qu'un corpus de mesure EXISTE avant de s'y fier.** Etat courant du poste : `.claude/CLAUDE.local.md`.
- **Echantillonner au niveau du TERME DISTINCT, jamais de l'occurrence**, et rendre SEPAREMENT le poids en occurrences. Jamais un seul des deux chiffres.
- **Ne jamais publier un RATIO sans avoir verifie que ses deux nombres viennent du meme chemin** (piege paye trois fois ; exemple vivant : `itemsFound` d'`init()` compte des paires terme-fichier, `aidex_status` des termes distincts). Vigilance sur tout NOUVEAU compteur rendu a un humain ou a un agent.
- **Trois reflexes** : suspecter l'unite avant les donnees quand un ecart depasse un facteur 2 ; preferer une question a reponse BINAIRE a un compte (`aidex_query` en `kinds: ["literal"]`) ; une explication qui reproduit la valeur exacte ne se discute pas.
- **Une deduction qui reposait sur un chiffre faux devient INCONNUE, pas FAUSSE.** Retirer une conclusion sans la remplacer est une fin legitime.
- **Calibrer un defaut sur des requetes REELLEMENT emises**, jamais sur des exemples ecrits a la main (source de trace : `.claude/CLAUDE.local.md`).

### Pistes CLOSES, ne pas rouvrir sans fait nouveau

Chacune a ete fermee par une mesure, pas par une opinion. Texte complet, chiffres et mesures : `docs/doctrine/closed-tracks.md`.

1. Elargir `LITERAL_SHAPE` a la ponctuation : refuse (boilerplate SQL), reteste sur Rust, meme profil.
2. Assouplir le seuil de la gate de position : choix de conception mesure, pas un accident.
3. Etendre `literalPosition` aux positions Rust (carte `abf0f501`, `wont`) : bruit. Reouverture si un langage tiers exhibe des cles de protocole ou de configuration REPETEES en position rejetee.
4. Optimiser le matching `contains` : 5 a 12 pourcent du cout d'un appel.
5. Indexer les commentaires de rationale (carte `70e5d584`, `wont`) : un `grep` fait mieux.
6. Le cout de reindexation comme argument contre une feature : tranche par l'operateur, ne plus l'invoquer.
7. Boost de recence au classement (`focus_paths` / `recent_paths`) : gain borne haute 3,0 pourcent des appels, plafond de 100 lignes atteint dans 5,4 pourcent des appels.
8. Couche LSP / graphe de relations, volet Rust : l'homonymie existe mais ne touche pas ce que l'agent cherche. Reouverture : une trace d'une VRAIE session de navigation dans du code Rust.
9. Diff au niveau entite, inspire de `sem` : besoin reel, solution sans effet sur les `Read`. Reouverture : une forme qui remplace la LECTURE du patch lui-meme, mesuree sur la meme trace.
10. Resolveurs de routes de frameworks, inspire de `mex` : `aidex_query` en `kinds: ["literal"]` rend deja routes et handler. Reouverture : une route cherchee NON rendue par la dimension `literal`.
11. Renvoyer le corps de methode pour supprimer le `Read` suivant (carte `93b4ace0`, `wont`) : gain borne haute inferieur au cout du schema. Reouverture : une mesure de la precision de choix de l'agent, impossible tant que le harnais A/B n'est pas viable.

### Pieges d'environnement, a recopier dans tout brief d'execution

- **`--runInBand` et `--maxWorkers=1` sont INTERDITS sur la suite de tests.** L'addon
  natif tree-sitter est charge une fois par processus alors que jest cree un contexte vm
  par fichier : des le deuxieme fichier d'un meme processus le parseur rend un arbre
  mort. Mesure : mono-processus 66 echecs sur 138, parallele par defaut 138 sur 138. Le
  compte varie d'un run a l'autre parce que jest tire l'ordre des fichiers de son cache
  de timings, ce qui donne l'illusion d'un defaut non deterministe dans le code. Ce piege
  a coute trois rapports de diagnostic dont deux avec une cause racine fausse.
  Le mode parallele ne suffit pas : avec plus de fichiers que de workers, jest reutilise
  un worker et le piege revient ; `jest.config.js` impose donc
  `workerIdleMemoryLimit: '1KB'` (un processus par fichier), verifie par
  `tests/guards/no-single-worker.globalSetup.js` (carte `e891ff6c`) : ne pas le
  surcharger en ligne de commande.
- **Un mauvais binaire `node` casse l'ABI de `better-sqlite3`** et fait echouer toute la
  suite en bloc, avec une cause qui n'a rien a voir. Binaire a utiliser sur le poste
  courant : `.claude/CLAUDE.local.md`.

## Contrainte runtime

**Node 22.x obligatoire** sur Windows 11 (builds recents type 26200). Un bug libuv dans Node 20.20.0 fait planter `npm install` au build natif (`tree-sitter`, `better-sqlite3`) avec `AssignProcessToJobObject: ERROR_INVALID_PARAMETER (87)` qui abort le process.

Si tu changes de version de Node, prevois `npm rebuild` pour recompiler les addons natifs sous le nouveau ABI.

Depuis upstream 2.2.1, le plancher declare est **Node >= 20** (`engines`, `.nvmrc`, check runtime dans `src/index.ts`) et `better-sqlite3` est passe en `^12` pour disposer des prebuilds Node 24. La contrainte Node 22 du fork reste plus stricte que le plancher upstream, pour la raison libuv ci-dessus.

Version exacte et chemin du binaire installes sur le poste courant : `.claude/CLAUDE.local.md`.

## Build & Run

```bash
npm install                     # First-time install
npm run build                   # After code changes (tsc + copy-assets)
```

Si tu veux skip les optional deps (`@xenova/transformers` ~50 MB, `sqlite-vec` ~5 MB), utilise `npm install --omit=optional` (embeddings semantiques restent alors inactifs, stub).

**Apres modification du code** : `npm run build`. Avec le daemon, il sort de lui-meme et le relais de chaque session en relance un sur le nouveau build ; en serveur direct (`AIDEX_DAEMON=off` ou client sans relais), redemarrer Claude Code / Desktop pour relancer le serveur MCP.

L'enregistrement du serveur MCP (JSON `mcpServers`, chemins node par client) est documente dans `README.md` -- section "Install". Le nom du serveur est `aidex`, prefixe des outils `mcp__aidex__aidex_*`.

**Declaration MCP et daemon partage** (spec : `docs/superpowers/specs/2026-12-02-aidex-daemon-design.md`, §6.1 a §6.5). La declaration MCP passe par le relais Rust `relay/target/release/aidex-relay.exe` (`--node`, `--entry`), qui lance ou rejoint un daemon partage unique par build (fichier d'etat `~/.aidex/daemon/<racine8>.json`). Commandes : `aidex daemon status|stop|restart [--force]`. Le daemon s'arrete apres 10 min sans aucune session (`AIDEX_DAEMON_IDLE_SEC`, 0 pour jamais). **Un `npm run build` fait sortir tout daemon lance depuis ce checkout, y compris ceux d'un run de tests en cours : jamais de build pendant une suite.** `AIDEX_DAEMON=off` force le serveur direct. Windows verrouille `aidex-relay.exe` tant qu'une session l'utilise : un `cargo build` du relais echoue alors.

## Outils

Les outils MCP (`aidex_query`, `aidex_signature`, `aidex_search`, etc.) sont declares nativement par le serveur a chaque session : leurs descriptions n'ont pas besoin d'etre dupliquees ici. Reference complete des parametres et exemples : `MCP-API-REFERENCE.md`. Guide detaille du dashboard Live/panels/controles du Log Hub : `docs/loghub-panel-dashboard.md`. Mesures et historique de la surface : `docs/doctrine/tools-surface.md`.

- **Le payload `tools/list` est du contexte paye a chaque session**, donc il obeit a la doctrine : un outil jamais appele est une taxe permanente. Les outils retires de la liste annoncee vivent dans `DEFAULT_DISABLED_TOOLS` (`src/server/tools.ts`) ; `AIDEX_TOOLS_DISABLE` arbitre (non definie : defaut ; `none` ou vide : tous annonces ; liste explicite : remplace le defaut).
- Le filtre est purement soustractif : chaque bras de `handleToolCall` reste atteignable par son nom.
- **Deny-list assumee, ne pas la convertir en allow-list** (arbitrage de l'operateur) : elle echoue ouvert, c'est accepte.
- **Un outil DIFFERE coute son schema complet** : `Available` ne veut pas dire gratuit.
- **`/context` n'est pas un instrument de facturation** : lire `usage.cache_creation_input_tokens` plus `usage.cache_read_input_tokens` du premier message assistant du transcript.
- **Avant d'ajouter un outil, mesurer son cout** en tokens par session (tarif observe : 4,2 a 4,5 octets de schema par token).
- Un message qui renvoie vers un outil retire donne une commande CLI executable (`cliCommand`, `src/commands/shared.ts`) ; `tests/tool-filter.test.js` refuse toute chaine de `src/` qui nomme un outil de `DEFAULT_DISABLED_TOOLS`, hors commentaire.

## Langues supportees

C#, TypeScript, JavaScript, Rust, Python, C, C++, Java, Go, PHP, Ruby, HCL/Terraform, Kotlin, Swift (14 langages).
Egalement indexes : `.astro` (frontmatter TypeScript parse via la grammaire TSX, template blanke pour preserver les numeros de ligne).

## Architecture

```
src/
├── index.ts     # Entry point (MCP + CLI)
├── server/      # Protocole MCP, handlers d'outils
├── commands/    # Implementation des outils (global/ : recherche multi-projets)
├── cli/         # Outils MCP exposes en CLI
├── daemon/      # Daemon partage : serveur de sessions, pool de workers, relecture du fichier d'etat, cycle de vie
├── embeddings/  # Recherche semantique (lazy-loading)
├── llm/         # Traduction et rerank des requetes
├── loghub/      # Log Hub + dashboard (port 3335)
├── viewer/      # Viewer interactif (3333) et progression SSE (3334)
├── db/          # SQLite (WAL), requetes, base globale
├── parser/      # Tree-sitter, extraction, filtres par langage
├── coverage/, relations/, utils/
relay/           # Relais Rust par session (Cargo) : lance ou rejoint le daemon
```

Le detail par fichier se lit avec `aidex_tree` / `aidex_signatures` ; l'ancien arbre detaille est dans `docs/doctrine/architecture-detail.md`.

## Tables principales

| Table | Contenu |
|-------|---------|
| `files` | Arborescence (path, hash, last_indexed) |
| `lines` | Lignes avec line_hash + modified timestamp |
| `items` | Termes indexes (case-insensitive) |
| `occurrences` | Vues des termes |
| `methods` | Prototypes de methodes |
| `types` | Classes / structs / interfaces |
| `signatures` | Header comments |
| `project_files` | Tous les fichiers du projet, avec type |
| `metadata` | Cle-valeur (sessions, notes) |
| `tasks` | Backlog (priority, status, tags, scheduling) |
| `task_log` | Historique des tasks (auto-log sur change) |
| `scheduled_tasks` | Mirror global dans `~/.aidex/global.db` |
| `embeddings` | Vecteurs (vec0 virtual table) + content_hash |

## Details d'implementation

- **Tree-sitter** : buffer 1 MB pour les gros fichiers
- **Hash-diff** : les timestamps de ligne sont preserves si le hash ne change pas
- **Arrow functions** : detectees comme methodes (volontaire, un peu de bruit)
- **Filtres keyword** : par langue dans `src/parser/languages/`

## Posture securite du fork

Le seul `overrides` du fork est `protobufjs: ^7.5.8` (violation semver majeure assumee, chemin embeddings uniquement) : a re-tester apres chaque refresh de dependances. Le hardening des dependances se traite en session dediee, jamais pendant un fix fonctionnel ni un merge upstream. Instantane date du 2026-08-10 (audit npm, detail) : `docs/doctrine/security-posture.md`.

## Agent skills

### Issue tracker

Les issues vivent dans le backlog roadmap partage `claude-peers` (outils `roadmap_*` du serveur MCP `kory-roadmap`), pas dans GitHub Issues, desactivees sur ce depot. Voir `docs/agents/issue-tracker.md`.

### Triage labels

Les cinq roles canoniques sont le champ `triage` natif des cartes, mapping identite. Voir `docs/agents/triage-labels.md`.

### Domain docs

Single-context : `CONTEXT.md` et `docs/adr/` a la racine, crees paresseusement quand un terme ou une decision se resout. Voir `docs/agents/domain.md`.

## Documentation complementaire

| Fichier | Contenu |
|---------|---------|
| `README.md` | Documentation publique (upstream + VOCSAP), y compris l'enregistrement MCP par client et l'usage CLI |
| `MCP-API-REFERENCE.md` | API MCP complete : tous les outils, leurs parametres et exemples d'appel, y compris le Log Hub (endpoints HTTP, exemples client par langage) |
| `docs/loghub-panel-dashboard.md` | Guide detaille du dashboard Live du Log Hub (widgets, endpoints `/panel` et `/control`, piege du compteur `button`) |
| `CHANGELOG.md` | Historique des versions |
| `docs/agents/` | Configuration lue par les engineering skills : tracker d'issues, roles de triage, docs de domaine |
| `docs/dev-notes/` | Notes privees au fork VOCSAP (exclues de git) -- index dans `.claude/CLAUDE.local.md` |
| `docs/doctrine/closed-tracks.md` | Pistes closes : texte complet, chiffres et mesures |
| `docs/doctrine/tools-surface.md` | Surface des outils MCP : mesures de cout, outils retires, arbitrage deny-list |
| `docs/doctrine/measurement-lessons.md` | Discipline de mesure : recits dates et episodes |
| `docs/doctrine/architecture-detail.md` | Arbre detaille de `src/` et `relay/` |
| `docs/doctrine/security-posture.md` | Instantane securite des dependances du 2026-08-10 |

## Configuration locale (optionnelle, hors git)

@./CLAUDE.local.md
