# Daemon AiDex partagé : conception

Date : 2026-12-02. Carte : `54c7be93`. Statut : VALIDÉ par l'opérateur le 2026-12-02 (révision 2, après challenge indépendant).
ADR associé : `docs/adr/0001-shared-daemon-rust-relay.md`.

Chaque affirmation factuelle porte une étiquette : MESURÉ (commande ou carte source), DÉDUIT (lecture du code, `fichier:ligne`), SUPPOSÉ (non vérifié), RAPPORTÉ (mesuré par un tiers, non refait ici). Une affirmation sans étiquette se lit SUPPOSÉ.

## 1. Problème et périmètre

Un serveur MCP AiDex tourne par session Claude Code, jusqu'à 23 sur le poste. Chacun coûte 77 à 116 Mo privés sans modèle, 395 à 429 Mo privés avec un modèle `jina-code` chargé (MESURÉ, carte `36a1d0a2`, `Get-Process` externe, PrivateMemorySize64).

Cible : un daemon Node par utilisateur et par racine de code, joint par un relais Rust par session.

Décisions opérateur du 2026-12-02, non rediscutées ici :

1. Daemon propre à AiDex, dans ce dépôt, utilisable par tout utilisateur d'AiDex.
2. Relais natif Rust par session, dans ce dépôt.
3. Aucune session n'attend une autre : tout appel d'outil passe par un pool de workers, le fil principal route.
4. Le viewer reste en processus CLI ; le daemon n'utilise jamais `exitOnLastClientClose`.
5. Les modèles d'embeddings vivent une seule fois, dans un worker dédié, avec cache multi-modèles (carte `613186f9`).

Hors périmètre : toute nouvelle fonction d'indexation, tout changement de `tools/list`, les hooks de réindexation (ils lancent leur propre CLI).

Prérequis : la carte `32fa4620` (Log Hub lié à `127.0.0.1`, `/blob` confiné) est corrigée avant le daemon (§5.5).

## 2. Structure actuelle

### 2.1 Prémisse

**Le protocole n'a pas d'état de session, mais le processus en a un.** Chaque outil de projet reçoit `path` et chaque appel ouvre puis ferme sa base (`src/commands/shared.ts:74-86`, DÉDUIT) : rien n'est gardé au nom d'un client. En revanche trois états de processus étaient par session sans que personne l'ait décidé, parce qu'un processus servait une session : le répertoire courant, l'environnement et les caches de module. Un daemon les rend communs à toutes les sessions et permanents. Chacun reçoit donc un traitement explicite (§2.2).

Conséquence pour l'instance unique : **un second daemon reste correct mais dégradé.** Correct, parce que SQLite arbitre les écritures entre processus. Dégradé, parce que deux daemons ne partagent ni leur file d'écriture par projet ni leurs modèles : collisions d'écriture résolues par attente, mémoire doublée.

### 2.2 États de processus et leur traitement

| État | Où | Traitement dans le daemon |
|---|---|---|
| Répertoire courant : un chemin relatif passe par `resolve()`, qui le complète par le cwd du processus sans le nommer (aucun `process.cwd()` à chercher dans ces fichiers) | `src/commands/init.ts:490`, `src/commands/session.ts:288`, `src/commands/coverage.ts:131` (DÉDUIT) | Le routeur rend absolu, contre le `cwd` du `HELLO`, tout argument déclaré « relatif au cwd » (§5.1). Sans cela `aidex_init path:"."` indexerait `~/.aidex`. |
| `AIDEX_TOOLS_DISABLE` | `src/server/tools.ts:68` | Transmis par session (§4.4). |
| Autres variables, dont les clés LLM | `src/commands/init.ts:462`, `src/llm/config.ts:69-76,138-148` | Globales au daemon (§4.4) ; pour les clés LLM, `~/.aidex/llm.json` fait foi (§12, Q5). |
| Cache de requête globale, 5 min, vidé par `invalidateGlobalCache()` dans l'isolat courant seulement | `src/commands/global/global-query.ts:62-77`, appelé en `update.ts:310` et `init.ts:770` | Désactivé dans le daemon : `noCache` forcé (`global-query.ts:89`). Une diffusion entre isolats est écartée : `global_query` fait partie des 11 outils qui totalisent 5 appels (CLAUDE.md), et les écritures faites par les hooks, hors serveur, n'ont jamais vidé ce cache. |
| `fileSizeCache`, jamais vidé | `src/embeddings/pipeline.ts:15-22` | Portée ramenée à un appel d'indexation. Sinon une taille périmée décide pour toujours si un fichier est embarqué. Défaut déjà présent en mode direct, à l'échelle d'une session. |
| `_upgradeAttempted`, posé avant le chargement et jamais remis | `src/llm/index.ts:158-163` | Remis à faux si le chargement échoue. Sinon un échec unique laisse le LLM en repli jusqu'à l'arrêt du daemon. |
| Table `modelId` vers `Embedder`, une par isolat (`getEmbedder`, livrée par le commit `1898e78`) | `src/embeddings/embedder.ts:72-89` | Dans le daemon elle tient des embedders distants (§5.4). `createEmbedder` n'a qu'un appelant, `getEmbedder` (`embedder.ts:82`). MESURÉ : `Grep 'createEmbedder\(' src/`, 2 lignes, la définition et cet appel. |
| Connexion `global.db` | `src/embeddings/store.ts:46-47` | Une par isolat, fermée à l'arrêt. |
| Viewer, Log Hub | `src/viewer/server.ts:35-45`, `src/loghub/log-server.ts:36-46` | Worker hôte unique (§5.5). |
| Serveur de progression, port 3334, utilisé par `global_init` seulement | `src/viewer/progress.ts:16`, `src/commands/global/global-init.ts:238` | `global_init` exclusif (§5.1). |

La carte `749334ac` refait cet inventaire sur tout `src/` avant le code : la liste ci-dessus vient d'une recherche des déclarations de module (`Grep '^(let\|var) \|^const \w+ = new (Map\|Set\|WeakMap)' src/`), pas d'une lecture de chaque fichier.

### 2.3 Autres faits

| Fait | Étiquette |
|---|---|
| Le transport stdio est créé en un seul endroit, `src/server/mcp-server.ts:39-45` ; `handleToolCall(name, args)` ne reçoit rien du client. | DÉDUIT |
| `aidex_query` est synchrone et réindexe jusqu'à 3 fichiers périmés (`src/commands/query.ts:129-160`) ; `update()` rend `success: false` sur erreur au lieu de lever (`src/commands/update.ts:324-334`), donc les trois tentatives s'enchaînent. | DÉDUIT |
| `init` écrit tous les fichiers dans une seule transaction (`src/commands/init.ts:610-636`). | DÉDUIT |
| Quatre sites lancent une mise à jour d'embeddings sans l'attendre : `src/commands/update.ts:313` et `:384`, `src/commands/note.ts:186`, `src/commands/task.ts:355`. | MESURÉ : `Grep '^\s*void \w+' src/`, 4 lignes hors `viewer/server.ts:3024` (code de page) |
| `query()` appelle `update()` et `remove()` (`src/commands/query.ts:147-149`) : une lecture peut donc lancer une tâche de fond. | DÉDUIT |
| 20 ouvertures `new Database(` dans `src/`, dans 9 fichiers. | MESURÉ : `Grep 'new Database\(' src/`, 20 lignes |
| Tout modèle passe par `createEmbedder` et l'interface `Embedder` à deux méthodes (`src/embeddings/embedder.ts:13-19,50`). | DÉDUIT |
| L'indexation d'embeddings en lot tourne dans un processus enfant (`src/commands/init.ts:39-56`). | DÉDUIT |
| Le rerank LLM passe par `await fetch` (`src/llm/reranker.ts:95`). | DÉDUIT |
| Seuls les chemins CLI passent `exitOnLastClientClose`. | MESURÉ : `aidex_query exitOnLastClientClose`, 5 occurrences, `run-tool.ts` et `viewer/server.ts` seulement |
| Le Log Hub écoute sur `0.0.0.0` sans authentification et `/blob` écrit à un chemin arbitraire (`src/loghub/log-server.ts:25,245-253`). | DÉDUIT, carte `32fa4620` |
| L'arrêt actuel ne ferme ni `global.db` ni le modèle (`src/index.ts:518-522`). | DÉDUIT |

Mesures reprises des cartes `fee5dabb`, `36a1d0a2` et `613186f9` :

- tree-sitter, better-sqlite3 (WAL) et onnxruntime fonctionnent dans des `worker_threads`. Un worker coûte environ 23 Mo RSS pour le premier, 80 Mo à quatre.
- RAPPORTÉ par le developer de `749334ac`, avec le vrai `build/server/tools.js` chargé : créer un worker prend 0,2 à 0,26 s ; RSS 39 Mo sans worker, 79 Mo avec un, 81 Mo avec quatre.
- `busy_timeout` effectif 5000 ms ; un second écrivain échoue après environ 5,5 s ; un lecteur n'est jamais bloqué.
- `aidex_query` p50 3,7 à 9 ms ; réindexation à la volée 60 à 400 ms ; `aidex_search` 220 ms de CPU ONNX plus environ 4,1 s de rerank.
- Un modèle `jina-code` en régime de requête : 331 à 367 Mo WS ; après un lot de 14 textes, environ 745 Mo WS qui ne redescendent pas ; rechargement 0,4 à 0,6 s.

## 3. Cible

```
Claude Code (session 1..N)
   | stdio, NDJSON
aidex-relay (Rust, un par session)
   | TCP 127.0.0.1, trames, HMAC mutuel
daemon Node (un par utilisateur et par racine de code)
   fil principal : sockets, sessions MCP, routeur, files par projet
   +-- pool court          : 1 à N workers, lectures et écritures
   +-- workers longs       : un worker éphémère par tâche longue
   +-- worker de recherche : aidex_search, sans modèle
   +-- workers de modèle   : un par modèle d'embeddings, inférence seule
   +-- worker hôte         : viewer, settings, Log Hub
```

Nouveaux modules : `src/daemon/` (`main`, `protocol`, `session`, `router`, `pool`, `worker`, `model-worker`, `remote-embedder`, `control`) et le crate `relay/`. `src/index.ts` gagne `daemon run|status|stop|restart`.

## 4. Protocole entre relais et daemon

### 4.1 Transport et découverte du port

**DÉCISION : TCP `127.0.0.1`, port attribué par l'OS, publié dans un fichier d'état.** Le daemon écrit `~/.aidex/daemon/<racine8>.json` par écriture atomique après `listen` : `pid`, `started_at_ms`, `instance` (32 octets aléatoires), `port`, `code_root`, `build_id`, `proto_min`, `proto_max`. `<racine8>` : 8 premiers caractères hexadécimaux du sha256 du chemin canonique du dossier de `build/index.js`.

| Option | Coût | Risque | Verdict |
|---|---|---|---|
| A. Dix ports candidats sondés en parallèle (Koryphaios) | élevé : 755 lignes de `discovery.rs` là-bas (MESURÉ : `wc -l`) | collisions de ports, règle « le plus bas gagne » à tester | écarté |
| **B. Port de l'OS publié dans un fichier d'état** | faible | courses sur le fichier, traitées ci-dessous | **retenu** |
| C. Port fixe unique | minimal | bloque un second compte ou une seconde racine | écarté |
| D. Pipe nommé | moyen | libuv ne fixe pas le descripteur de sécurité (nodejs/node#47086) | écarté par la carte |

Force décisive : un second daemon est correct (§2.1), donc le port n'a pas à servir de verrou d'instance.

**Identité du daemon.** Node n'a pas d'API d'heure de création de processus. RAPPORTÉ par le challenger : `performance.timeOrigin` et `Get-Process StartTime` diffèrent de 19,87 ms, donc une comparaison stricte échoue toujours. Deux preuves distinctes remplacent le `pid_start` de Koryphaios :

- qui écoute : `CHALLENGE` porte `instance`, couvert par le MAC ; le relais exige qu'il égale celui du fichier ;
- quel processus arrêter : le relais compare l'heure de création lue dans le noyau à `started_at_ms`, avec une tolérance de 2 s.

**Cas à l'ouverture, côté relais :**

| Fichier d'état | PID | Connexion (300 ms) | Action |
|---|---|---|---|
| absent | | | course de lancement (§6.1) |
| présent | mort | | fichier périmé : course de lancement |
| présent | vivant | acceptée, `instance` égal | session |
| présent | vivant | acceptée, `instance` différent ou MAC faux | course de lancement |
| présent | vivant | refusée ou sans réponse | « PID vivant, écoute fermée » : PID réutilisé ou daemon en fin de vie ; course de lancement, le nouveau daemon réécrit le fichier |
| présent | vivant | acceptée, pas de `CHALLENGE` pendant 30 s | daemon muet : arrêt du PID après contrôle de `started_at_ms`, puis course de lancement |

Le relais ne tente jamais une connexion sans délai : le piège Windows des 2 s (RAPPORTÉ, Koryphaios) est borné à 300 ms.

**Propriété du fichier d'état.** Un daemon retire son fichier au DÉBUT de toute sortie (inactivité, arrêt demandé, build périmé), avant de fermer quoi que ce soit, et seulement si `pid` et `instance` y sont encore les siens. Il ne supprime jamais le fichier d'un autre. Lire puis supprimer n'est pas atomique : la fenêtre restante coûte un daemon de trop, qui se retire seul (§6.1).

### 4.2 Trames

Longueur `u32` little-endian, un octet de type, charge UTF-8. Charge maximale 16 Mio, 64 Kio avant authentification.

| Type | Sens | Charge |
|---|---|---|
| `0x01 CHALLENGE` | daemon vers relais | `{proto_min, proto_max, daemon_nonce, instance}` |
| `0x02 AUTH` | relais vers daemon | `{proto_min, proto_max, relay_nonce, mac}` |
| `0x03 AUTH_OK` | daemon vers relais | `{proto, mac}` |
| `0x04 HELLO` | relais vers daemon | §4.4 |
| `0x05 WELCOME` | daemon vers relais | `{session_id, build_id, global_env}` |
| `0x10 MCP` | deux sens | un message JSON-RPC |
| `0x12 BYE` | relais vers daemon | `{reason}` |
| `0x13 PING`, `0x14 PONG` | relais, daemon | vide |
| `0x15 ERROR` | daemon vers relais | `{code, message}` |
| `0x20 CONTROL` | CLI vers daemon | `{op: "status" \| "stop"}` |

Codes d'`ERROR` : `proto_mismatch`, `hello_invalid`, `session_limit`, `shutting_down`, `control_invalid`.

### 4.3 Authentification

**DÉCISION : HMAC-SHA256 mutuel sur nonces, clé de 32 octets dans `~/.aidex/daemon.key`, sans scellement des trames en version 1.**

Un client non authentifié obtiendrait la lecture et l'écriture de tous les index, et `aidex_screenshot`. Un faux daemon pourrait renvoyer des résultats d'outil forgés dans le contexte d'un agent. Les deux sens sont donc prouvés ; le relais n'envoie `HELLO` qu'après le MAC du daemon ; les MAC couvrent la transcription.

**Formule des MAC**, telle que le relais l'implémente (`relay/src/auth.rs:22-91`, DÉDUIT) :

```
mac(role, parts) = base64url_sans_padding(
    HMAC-SHA256(clé, "aidex-daemon-v1|" + role + "|" + parts.join("|")) )
h(x) = base64url_sans_padding( SHA-256(x) )

AUTH.mac    = mac("relay",  [daemon_nonce, relay_nonce, h(CHALLENGE), proto_min, proto_max])
AUTH_OK.mac = mac("daemon", [relay_nonce, daemon_nonce, h(CHALLENGE), h(AUTH), proto])
```

- `clé` : les 32 octets obtenus en décodant les 64 caractères hexadécimaux du fichier de clé, jamais les 64 caractères eux-mêmes (`auth.rs:174-180`).
- Nonces : 32 octets aléatoires, transmis en base64url sans padding ; ils entrent dans le message signé sous leur forme texte.
- `proto_min`, `proto_max`, `proto` : en décimal.
- `h(CHALLENGE)` et `h(AUTH)` portent sur les octets exacts de la charge reçue, MAC compris pour `AUTH`. **Le daemon garde donc les octets bruts de `CHALLENGE` tel qu'il l'a émis et de `AUTH` tel qu'il l'a reçu** ; il ne les resérialise jamais avant de les hacher. Même contrainte côté relais.
- Vérification en temps constant des deux côtés.

Un fichier de vecteurs partagé fait foi pour les deux implémentations : `relay/tests/vectors/auth-v1.json` (clé, nonces, charges brutes, MAC attendus). Le test Rust et le test Node le lisent tous les deux ; une divergence entre les implémentations se voit là, pas en intégration.

**La clé.**

- Format du fichier : 64 caractères hexadécimaux, soit 32 octets.
- Seul le relais la crée : fichier temporaire au nom aléatoire puis lien dur vers le nom final, qui échoue si la cible existe ; le perdant d'une course relit la clé du gagnant.
- Windows : `CreateFileW` avec un descripteur de sécurité protégé, avant le premier octet.
- **Node n'a pas d'API d'ACL.** Sous Windows le daemon ne peut donc pas auditer la DACL : le relais est le seul gardien, il la vérifie et la répare à chaque ouverture, avant de lire la clé. Sous POSIX le daemon vérifie le mode (`0600`) par `fs.stat` et refuse de démarrer sinon. Résidu accepté : un daemon lancé à la main sous Windows fait confiance à la DACL en place. Écarté : faire lire la DACL au daemon par `icacls`, sortie localisée et fragile.
- Connexions non authentifiées : 16 au plus, 9 s au plus.

Menace couverte : un autre compte OS, un conteneur qui joint le loopback de l'hôte. Non couverte, par construction : un processus du même utilisateur.

**Le canal authentifié ne vaut que si rien d'autre n'écoute sans preuve.** Le Log Hub actuel écoute sur `0.0.0.0` sans authentification et écrit des fichiers à un chemin arbitraire : dans un daemon il vivrait aussi longtemps que lui. La carte `32fa4620` est un prérequis (§5.5).

| Option | Ce qu'elle ajoute | Coût |
|---|---|---|
| Loopback sans preuve | rien | écartée |
| **HMAC mutuel, trames en clair** | personne sans la clé ne parle au daemon ni ne l'imite | faible |
| HMAC mutuel et AES-256-GCM | un autre compte qui capture le loopback ne lit rien | moyen |

Tranché par l'opérateur : pas de scellement en version 1 (§12, Q1).

### 4.4 HELLO

| Champ | Usage |
|---|---|
| `proto` | égal à `AUTH_OK.proto` |
| `relay_version`, `pid` | diagnostic |
| `code_root` | refus si différent de celui du daemon |
| `cwd` | chemin absolu validé ; base de résolution des arguments relatifs (§5.1) |
| `tools_disable` | `null` si la variable est absente, sinon sa valeur, vide comprise |

`HELLO` ne porte pas d'identifiant de build : le daemon se compare au disque, jamais à ce qu'un relais lui dit (§6.4).

**DÉCISION : `AIDEX_TOOLS_DISABLE` est transmis par session.** `applyToolFilter` distingue « non définie » de « vide » (`src/server/tools.ts:71-77`), d'où le `null` ; elle prend la valeur en paramètre, `process.env` par défaut pour le serveur direct.

**DÉCISION : les autres variables sont globales au daemon.** `WELCOME.global_env` rend `AIDEX_SUCCESS_MODE`, `AIDEX_INIT_SUCCESS_MODE` et `AIDEX_LLM_MODEL` ; le relais écrit une ligne sur stderr si la sienne diffère. Clés LLM : `~/.aidex/llm.json` fait foi, et `daemon status` signale une configuration venue de l'environnement (§12, Q5).

### 4.5 Une connexion par session

**DÉCISION : une connexion TCP persistante par relais.** Les requêtes parallèles d'une session y sont multiplexées par leur `id` JSON-RPC ; le daemon indexe les requêtes en vol par (connexion, `id`). Un `Server` du SDK MCP par connexion, sur un `RelayTransport`, au point d'insertion `src/server/mcp-server.ts:39-45`. `initialize` et `tools/list` sont servis par le fil principal. SUPPOSÉ : le SDK accepte plusieurs `Server` et un transport sur mesure.

### 4.6 Coupure, reconnexion, rejeu d'`initialize`

**DÉCISION : le relais garde `initialize` et `notifications/initialized` et les rejoue après chaque `WELCOME`**, avec un `id` réécrit, en avalant la réponse.

- **Appel en vol à la coupure** : erreur JSON-RPC « aidex daemon connection lost; this call may or may not have been executed ». Jamais rejoué par le relais : `note` et `task` ne sont pas idempotents. La reprise garde donc la session, pas l'appel.
- **Appel pas encore transmis** : mis en file, 64 au plus et 15 s au plus, puis transmis une fois. Au-delà : « NOT executed, retry ». Une erreur coûte un tour d'inférence ; un appel non transmis peut attendre sans risque.
- Reconnexion : 100 ms doublés jusqu'à 5 s, gigue de 0 à 25 pourcent.
- `PING` toutes les 15 s, `PONG` attendu en 10 s.
- Tous les délais du relais et du daemon sont comptés sur une horloge monotone. Au réveil d'une veille, un `PING` sans réponse mène à une reconnexion ordinaire.
- Pas de `tools/list_changed`.

## 5. Routage et pool de workers

### 5.1 Voies

Une seule table, totale, vérifiée par un test contre `declaredTools()`. Elle porte pour chaque outil sa voie et ses arguments relatifs au cwd. Un outil inconnu tombe en voie `write`, clé globale.

| Voie | Exécution | Outils (classement initial) |
|---|---|---|
| `read` | pool court, sans file | `query`, `signature`, `signatures`, `summary`, `tree`, `files`, `edges`, `status`, `coverage`, `links`, `scan`, `global_query`, `global_signatures`, `global_status` |
| `write` | pool court, une à la fois par projet | `update`, `remove`, `describe`, `link`, `unlink`, `note`, `task`, `tasks`, `session`, `global_refresh`, `global_guideline` |
| `long` | worker éphémère ; 2 simultanés au plus ; `init` tient la voie d'écriture de son projet ; `global_init` exclusif | `init`, `global_init`, `screenshot`, `windows` |
| `search` | worker de recherche, 8 en vol au plus | `search` |
| `host` | worker hôte unique | `viewer`, `settings`, `log` |

Le classement de `tasks`, `scan`, `status`, `session` et `global_guideline` est SUPPOSÉ d'après leur nom ; la carte `749334ac` relit chaque handler.

`scan` est classé `read` par son nom, mais c'est un parcours de disque de durée non bornée : candidat à la voie `long`, à mesurer au lot 4 avant de le déplacer.

**Arguments relatifs au cwd.** Avant de transmettre un appel, le routeur rend absolus, contre le `cwd` du `HELLO`, les arguments de chemin. **La liste est dérivée des schémas déclarés, pas écrite à la main** : tout outil dont le schéma expose `path` (RAPPORTÉ : 26 des 33 outils), plus `target` de `coverage` et `save_path` de `screenshot`. Un outil ajouté par un merge upstream avec un `path` est donc couvert sans que personne y pense. Un chemin de fichier relatif au projet (`file`) n'est pas touché. Les handlers ne reçoivent plus jamais un chemin que `resolve()` compléterait par le cwd du daemon.

**Clé de projet.** Chemin résolu, mis en minuscules sous Windows, comme `normalizeProjectPath` (`src/viewer/server.ts:57-60`). Résidu : une jonction ou un lien donne deux clés pour une base ; SQLite arbitre.

### 5.2 Écritures par projet

**DÉCISION : file d'écriture par projet dans le routeur, délais d'attente SQLite courts dans le daemon, et suivi des tâches de fond.**

1. **File.** Deux outils `write` ou `long` sur le même projet ne tournent jamais ensemble dans le daemon. Deux projets ne s'attendent pas.
2. **Tâches de fond.** Quatre sites lancent une mise à jour d'embeddings sans l'attendre : `update` et `remove` (`update.ts:313,384`), `note` (`note.ts:186`), `task` (`task.ts:355`). Comme `query()` appelle `update()` et `remove()`, une tâche de fond peut naître dans la voie `read` aussi. **La règle « pas de recyclage ni d'arrêt avec une tâche de fond en cours » vaut donc pour tous les workers, quelle que soit la voie.** Une tâche née d'une `aidex_query` ne tient aucune voie d'écriture : son embedding peut croiser celui d'un `update` du même fichier, et le dernier écrit l'emporte. Résidu accepté, l'embedding étant déjà « au mieux » dans le code (`update.ts:23-25`). Le worker enregistre ces promesses (un registre que le serveur direct ignore). Le résultat de l'appel part tout de suite ; la voie d'écriture du projet n'est rendue que quand le registre du worker est vide pour cet appel, et un worker n'est jamais recyclé ni arrêté avec une tâche de fond en cours. Sans cela un recyclage tuerait l'écriture en silence, et deux `update` du même fichier écriraient leurs embeddings dans le désordre. Coût : une écriture suivante sur le même projet attend la fin de l'embedding ; les lectures n'attendent jamais.
3. **`aidex_query`** reste en voie `read`. Quand la voie d'écriture du projet est occupée, le routeur lui passe un drapeau interne (`skipStaleReindex`, absent du schéma MCP) : elle rend son résultat avec `staleFiles`, forme que `QueryResult` porte déjà.
4. **Écrivains hors du daemon.** Une CLI, un hook, un serveur de repli ou un second daemon écrivent sans passer par la file, et `init` tient une transaction unique. Avec le `busy_timeout` de 5 s, une `aidex_query` bloquerait son worker jusqu'à 3 fois 5 s (DÉDUIT, §2.3), et le drapeau du point 3 ne voit pas ces écrivains. Dans le daemon, le délai est donc ramené à 250 ms pour la réindexation à la volée et à 1 s pour les outils `write`. À l'échéance : `aidex_query` rend son résultat avec `staleFiles`, un outil `write` rend l'erreur de verrou actuelle. Les valeurs 250 ms et 1 s sont SUPPOSÉES, à régler sur la mesure d'attente du §5.3.

   Périmètre du réglage : sur les 20 ouvertures de base du code, le lot 1 règle celles de l'index de projet (`src/db/database.ts:24`), de `global.db` (`src/db/global-database.ts:87`) et du store d'embeddings (`src/embeddings/store.ts:52,291`). Les ouvertures de `settings` et du viewer gardent 5 s : elles tournent dans le worker hôte, hors du pool court. Le réglage se fait par module, donc par isolat : il n'est juste que pour un worker qui traite un appel à la fois. Le worker de recherche, qui en traite plusieurs, garde un seul délai pour tous ses appels.

Écarté : affinité projet vers worker ; s'en remettre au `busy_timeout` de 5 s.

### 5.3 Taille du pool

**DÉCISION : pool court de 1 à N workers, N = 4 par défaut (`AIDEX_DAEMON_WORKERS`, 1 à 16), créés à la demande, ramenés à 1 après 60 s d'inactivité et sans tâche de fond.**

- Mémoire à N = 4 : 80 Mo RSS (MESURÉ, `fee5dabb`) ; 81 Mo avec le vrai module d'outils (RAPPORTÉ, §2.3). Le premier worker porte presque tout le coût, les suivants 1 à 2 Mo.
- Créer un worker prend 0,2 à 0,26 s (RAPPORTÉ), soit plus de vingt fois un appel court. **Un worker est donc créé au démarrage du daemon, avant le premier appel ; les suivants le sont sous charge**, quand un appel trouve tous les workers occupés. Le plancher du pool reste 1 : le dernier worker n'est jamais retiré.
- Pire appel de la voie courte : 3 réindexations de 250 ms au plus face à un écrivain externe, 400 ms sinon. Un cinquième appel simultané attend donc moins d'une seconde au pire (DÉDUIT).
- La demande réelle de concurrence n'est pas mesurée. Le daemon compte les attentes en file et les rend dans `daemon status` : N se recalibre sur ce compteur.

### 5.4 Workers de modèle, worker de recherche, éviction

**DÉCISION : un worker par modèle, pas une table de modèles dans un seul worker.** La mémoire ne se rend qu'en terminant le fil (MESURÉ, `613186f9`).

**DÉCISION : la couture est `createEmbedder`.** Dans tout worker du daemon, `createEmbedder(model)` rend un `Embedder` distant qui envoie les textes au worker du modèle par `MessagePort`. Aucun autre isolat ne charge de modèle ; `pipeline.ts` et `search.ts` restent inchangés ; une recherche sur des projets de modèles différents fonctionne sans cas particulier. La table `modelId` vers `Embedder` existe déjà (`getEmbedder`, commit `1898e78`) et `createEmbedder` n'a qu'un appelant : la couture tient en un point.

**Worker de recherche.** `aidex_search` s'y exécute, sans modèle, 8 en vol au plus : une recherche n'attend jamais le rerank d'une autre.

**Éviction, par inactivité :**

| Paramètre | Rôle | Défaut proposé |
|---|---|---|
| `model_idle_sec` | un worker de modèle sans requête depuis ce délai est terminé | 900 |
| `batch_texts_threshold` | au-delà, le worker est marqué « gonflé » | 8 |
| `inflated_idle_sec` | un worker gonflé est terminé après ce délai sans requête | 60 |
| `max_model_workers` | garde-fou | 3 |

Un worker en cours d'inférence n'est jamais terminé. Seuils 8 et 60 SUPPOSÉS. SUPPOSÉ aussi : terminer le fil rend la mémoire au système.

Écritures dans `global.db` : courtes, depuis plusieurs workers, arbitrées par le délai de 1 s du §5.2 ; pas de file dédiée en version 1.

L'indexation d'embeddings en lot reste dans le processus enfant existant.

### 5.5 Worker hôte

`viewer`, `settings` et `log` gardent un état de module et ouvrent les ports 3333 et 3335. Ils vont au même worker, créé au premier appel, jamais recyclé tant qu'un serveur écoute. Le viewer lancé par la CLI reste dans son propre processus.

- Le daemon n'appelle jamais `startViewer` avec `exitOnLastClientClose` ; un test de câblage le fige.
- **Log Hub : `127.0.0.1` et `/blob` confiné à son dossier par défaut**, par la carte `32fa4620`, prérequis du lot daemon. Le confinement supprime aussi la lecture de `process.cwd()` (`log-server.ts:248`).
- SUPPOSÉ : dans un worker, `process.exit()` n'arrête que ce worker.

Le port 3334 n'appartient pas à cette voie : c'est le serveur de progression de `global_init` (§2.2).

## 6. Cycle de vie

### 6.1 Lancement par le relais

1. Le relais vérifie ou crée la clé.
2. Il suit la table du §4.1.
3. Course de lancement : création exclusive de `~/.aidex/daemon/<racine8>.launch`. Le gagnant lance `<node> build/index.js daemon run`, détaché, sans fenêtre, cwd `~/.aidex`, `CREATE_BREAKAWAY_FROM_JOB` (retiré et journalisé si refusé). Les perdants relisent le fichier d'état après 200 à 800 ms. Verrou périmé après 15 s ou PID mort.
4. Le relais ne lit aucun octet de stdin avant `WELCOME`.

Interpréteur : `--node`, sinon `AIDEX_NODE`, sinon `node` du PATH. Environnement du daemon : celui du relais, moins `AIDEX_TOOLS_DISABLE` et les variables `CLAUDE_CODE_*`.

**Daemon en trop.** Chaque daemon relit le fichier d'état 2 s après son `listen`, puis toutes les 30 s. S'il n'y figure plus, il ferme son écoute, ne touche pas au fichier, et sort quand sa dernière session se ferme. Entre-temps il sert ses sessions, correct mais dégradé (§2.1).

### 6.2 Repli sur le serveur direct

**DÉCISION : repli au démarrage de la session seulement.** Sans `WELCOME` dans les 10 s, le relais lance `<node> build/index.js` avec son stdio d'origine. `AIDEX_DAEMON=off` force ce chemin. Sans binaire de relais, la configuration MCP garde la forme actuelle.

Un serveur de repli est un écrivain externe au daemon : il relève du point 4 du §5.2.

### 6.3 Arrêt

Toute sortie commence par le retrait du fichier d'état (§4.1).

- **Inactivité** : `AIDEX_DAEMON_IDLE_SEC` secondes sans session (600 par défaut, 0 pour jamais). Fermer l'écoute, attendre les poignées de main en cours, recompter, sortir si zéro.
- **Arrêt demandé** : refuser les nouvelles sessions, laisser finir les appels en vol et les tâches de fond (10 s au plus), puis fermer.
- **Fermeture** : workers de modèle terminés, connexions `global.db` fermées, viewer et Log Hub arrêtés.
- Un rejet non géré du fil principal est journalisé sans sortie. Un worker qui meurt est recréé ; son appel en vol reçoit une erreur.

### 6.4 Deux versions du build

Après `npm run build`, un daemon vivant garde l'ancien code, mais tout import paresseux (`src/server/tools.ts:3290`) et tout worker créé ensuite chargent le nouveau (DÉDUIT). Les workers de modèle sont créés et recyclés pendant toute la vie du daemon : le mélange n'est pas un cas limite.

**DÉCISION : un identifiant de build lu sur disque, et un retrait ordonné.**

- `npm run build` écrit `build/.build-id` en dernière étape. Le daemon le garde en mémoire à son démarrage.
- **Le daemon se compare au fichier sur disque, jamais à un relais** : à chaque nouvelle connexion, avant de créer un worker, et toutes les 30 s. Un relais ancien ne peut donc pas faire sortir un daemon neuf.
- Dès qu'il se sait périmé : il retire son fichier d'état, ferme son écoute, et ne crée plus aucun worker.
- Une session sans appel en vol est fermée tout de suite ; son relais se reconnecte, lance ou rejoint le daemon neuf, rejoue `initialize`. Rien n'est perdu.
- Une session avec un appel court en vol est fermée quand il se termine (10 s au plus).
- `init` et `global_init` ne sont pas attendus : leur session est fermée, leur worker éphémère finit son travail avec le code qu'il a chargé, puis le daemon sort.
- `aidex daemon restart` déclenche la même séquence.

Résidu accepté : pendant l'écriture des fichiers par `tsc`, avant le nouvel identifiant, un import tardif peut charger un fichier neuf. Les serveurs directs ont ce défaut aujourd'hui.

Limite acceptée par le team-lead : seul `npm run build` écrit l'identifiant. `npm run watch`, `npm run dev` et un `tsc` lancé à la main réécrivent `build/` sans le changer (`package.json`, scripts `watch` et `dev`) : le daemon ne se sait alors pas périmé et sert un code mélangé. Après l'un de ces trois chemins, `aidex daemon restart` est à lancer à la main.

**Coexistence (défendue par le challenger, écartée par l'opérateur, §12, Q2).** L'ancien daemon servirait ses sessions jusqu'à leur fermeture, sans jamais en couper une. L'argument est juste sur un point : un second daemon est correct. Il est rejeté comme comportement par défaut pour trois raisons. L'ancien daemon devrait continuer à créer des workers, donc à charger du code neuf sous un fil principal ancien, ce que l'identifiant de build sert à empêcher. Les sessions du poste vivent des jours : chaque build laisserait un daemon et ses modèles en mémoire. Et la séquence retenue ne perd rien de ce que la coexistence protège, puisqu'elle ne coupe aucun appel en vol.

Deux clones d'AiDex : un daemon par racine.

## 7. Bornes

| Borne | Valeur |
|---|---|
| Sessions | 64 |
| Requêtes en vol par session | 32 |
| Connexions non authentifiées | 16, 9 s |
| File du relais pendant une reconnexion | 64 requêtes, 15 s |
| Tâches longues simultanées | 2, `global_init` exclusif |
| Recherches simultanées | 8 |
| Workers de modèle | 3 |
| Délai SQLite : réindexation à la volée, outil `write` | 250 ms, 1 s |

## 8. Mémoire attendue

Pas de ratio : les instruments diffèrent. Composants :

- daemon sans modèle : proche d'un serveur actuel, 106 à 116 Mo privés (SUPPOSÉ), plus environ 28 Mo RSS pour quatre workers (MESURÉ) ;
- un worker de modèle `jina-code` : 331 à 367 Mo WS pour un processus nu plus ce worker (MESURÉ) ; environ 745 Mo WS après un lot, jusqu'à son recyclage ;
- un relais Rust : non mesuré.

Mesure finale, même instrument avant et après : carte `50a8be3a`.

## 9. Mesures à faire avant le code

| Mesure | Carte | Ce qu'un résultat contraire change |
|---|---|---|
| Un enfant lancé par `spawn` après `listen` hérite-t-il du socket d'écoute sous Node 22 et Windows ? | `749334ac` | indexation en lot dans un worker éphémère |
| Le SDK MCP accepte plusieurs `Server` et un transport sur mesure | `749334ac` | réponse à `initialize` écrite à la main |
| `process.exit()` dans un worker n'arrête que le worker | `749334ac` | garde autour des handlers |
| Durée de démarrage du daemon jusqu'à `listen` | `749334ac` | fenêtre de repli de 10 s |
| Écart entre `started_at_ms` et l'heure de création lue par le relais, sur 20 lancements | `f161cce3` | tolérance de 2 s |
| RSS d'un relais au repos | `f161cce3` | bilan mémoire |
| Un daemon lancé depuis une tuile Kory survit à sa fermeture | `f161cce3` | lancement hors job |
| Mémoire du processus après la fin d'un worker de modèle gonflé | `613186f9` | modèles en processus enfant, décision 5 à rouvrir |
| Coût d'un worker du pool qui charge vec0 et ouvre `global.db` | `613186f9` | façade `getEmbeddings()` distante |
| Chevauchement réel des appels AiDex entre sessions, sur la trace | `50a8be3a` | N, délais du §5.2 |

## 10. Lots

0. `32fa4620`, Log Hub : prérequis.
1. `749334ac`, daemon Node : inventaire des états de processus (§2.2), `src/daemon/`, protocole, routeur, voies, registre des tâches de fond, délais SQLite, `daemon run|status|stop|restart`, `build-id`. Testable par un faux relais en Node.
2. `613186f9`, embeddings, en deux temps : la table `modelId` vers `Embedder` est livrée (commit `1898e78`) ; restent la portée de `fileSizeCache`, hors daemon, puis l'`Embedder` distant et les workers de modèle.
3. `f161cce3`, relais Rust : crate `relay/`, clé et DACL, table d'ouverture du §4.1, lancement, repli, rejeu. Les modules `auth`, `winacl`, `spawn` et `frame` de Koryphaios sont une base mesurée sous Windows.
4. `50a8be3a`, migration : `aidex setup` écrit la forme relais quand le binaire existe, mesure finale.

Correctifs utiles aussi au serveur direct, livrables seuls : `_upgradeAttempted`, `fileSizeCache`.

## 11. Révision après challenge indépendant (2026-12-02)

Citations du challenger relues une par une dans le code avant d'être reprises.

| Point | Verdict | Où |
|---|---|---|
| 1a. Un daemon sortant supprime le fichier d'état d'un autre | accepté | §4.1, §6.3 |
| 1b. Pas d'heure de création en Node, comparaison stricte impossible | accepté : `instance` authentifié et tolérance de 2 s | §4.1 |
| 1c. Cas « PID vivant, écoute fermée » non écrit | accepté | §4.1 |
| 2. Log Hub en `0.0.0.0` sans authentification | accepté, prérequis `32fa4620` | §4.3, §5.5 |
| 2. Pas d'API d'ACL en Node | accepté : le relais seul gardien sous Windows | §4.3 |
| 3a. Embedding lancé sans attente, tué par un recyclage | accepté | §5.2 point 2 |
| 3b. `invalidateGlobalCache` par isolat | accepté ; remède différent : cache désactivé, pas de diffusion | §2.2 |
| 3c. Écrivain externe, 3 fois 5 s ; casse du chemin | accepté | §5.1, §5.2 point 4 |
| 4. Comparer au disque, retirer le fichier d'état, ne pas attendre `init` | accepté | §6.4 |
| 4. Coexistence par défaut | rejeté ; écarté aussi par l'opérateur (Q2) | §6.4, §12 |
| 5. Prémisse « aucun état de session » | accepté, reformulée | §2.1 |
| 5a. Chemins relatifs contre le cwd du daemon | accepté | §5.1 |
| 5b. Caches devenus permanents | accepté | §2.2 |
| 5c. Deux daemons sans file commune | accepté : « correct mais dégradé » | §2.1 |
| 5d. Reprise non gratuite pour `note` et `task` | accepté : un appel en vol n'est jamais rejoué | §4.6 |
| Port 3334 attribué à tort à `settings` | accepté, corrigé | §2.2, §5.5 |

Non examinés par le challenger, traités ici sans contradicteur : veille de la machine (§4.6, horloge monotone), course à la création de la clé (§4.3, lien dur). Reste une mesure : plusieurs `Server` MCP dans le SDK (§9).

## 12. Arbitrages de l'opérateur

Rendus le 2026-12-02 à 10:13, transmis par le team-lead.

| Sujet | Décision | Écarté |
|---|---|---|
| Q1. Scellement des trames | Pas de scellement en version 1 : HMAC mutuel seul. Ajout possible par `proto` 2. | AES-256-GCM dès le départ. |
| Q2. Daemon périmé après `npm run build` | Retrait ordonné automatique (§6.4). | CLI seule ; coexistence jusqu'à la fermeture des sessions. |
| Q3. Binaire du relais | Construit en local par `cargo` ; le mode daemon est optionnel. | Binaires par plateforme produits en CI. |
| Q4. Arrêt sur inactivité | 600 s sans session. | Jamais ; 60 s. |
| Q5. Clés LLM en mode daemon | `~/.aidex/llm.json` fait foi ; `daemon status` signale une configuration venue de l'environnement. | Variables de clé transmises dans `HELLO`. |
| Q6. Défaut du Log Hub | Corrigé dans le fork (carte `32fa4620`). | Signalement à l'auteur upstream. |

Aucune question ouverte.
