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

Cette section décrit l'état du code au 2026-12-02, avant le lot daemon ; ses `fichier:ligne` suivent le code actuel. Deux points ont changé depuis : le Log Hub écoute sur `127.0.0.1` et `/blob` est confiné à son dossier (carte `32fa4620` ; `src/loghub/log-server.ts:25,39`), et `_upgradeAttempted` est remis à faux quand le chargement échoue (`src/llm/index.ts:166`).

### 2.1 Prémisse

**Le protocole n'a pas d'état de session, mais le processus en a un.** Chaque outil de projet reçoit `path` et chaque appel ouvre puis ferme sa base (`src/commands/shared.ts:74-78`, DÉDUIT) : rien n'est gardé au nom d'un client. En revanche trois états de processus étaient par session sans que personne l'ait décidé, parce qu'un processus servait une session : le répertoire courant, l'environnement et les caches de module. Un daemon les rend communs à toutes les sessions et permanents. Chacun reçoit donc un traitement explicite (§2.2).

Conséquence pour l'instance unique : **un second daemon reste correct mais dégradé.** Correct, parce que SQLite arbitre les écritures entre processus. Dégradé, parce que deux daemons ne partagent ni leur file d'écriture par projet ni leurs modèles : collisions d'écriture résolues par attente, mémoire doublée.

### 2.2 États de processus et leur traitement

| État | Où | Traitement dans le daemon |
|---|---|---|
| Répertoire courant : un chemin relatif passe par `resolve()`, qui le complète par le cwd du processus sans le nommer (aucun `process.cwd()` à chercher dans ces fichiers) | `src/commands/init.ts:490`, `src/commands/session.ts:288`, `src/commands/coverage.ts:131` (DÉDUIT) | Le routeur rend absolu, contre le `cwd` du `HELLO`, tout argument déclaré « relatif au cwd » (§5.1). Sans cela `aidex_init path:"."` indexerait `~/.aidex`. |
| `AIDEX_TOOLS_DISABLE` | `src/server/tools.ts:72` | Transmis par session (§4.4). |
| Autres variables, dont les clés LLM | `src/commands/init.ts:462`, `src/llm/config.ts:69-76,138-149` | Globales au daemon (§4.4) ; pour les clés LLM, `~/.aidex/llm.json` fait foi (§12, Q5). |
| Cache de requête globale, 5 min, vidé par `invalidateGlobalCache()` dans l'isolat courant seulement | `src/commands/global/global-query.ts:62-77`, appelé en `update.ts:311` et `init.ts:771` | Désactivé dans le daemon : `noCache` forcé (`global-query.ts:97`). Une diffusion entre isolats est écartée : `global_query` fait partie des 11 outils qui totalisent 5 appels (CLAUDE.md), et les écritures faites par les hooks, hors serveur, n'ont jamais vidé ce cache. |
| `fileSizeCache`, jamais vidé | `src/embeddings/pipeline.ts:15-21` | Portée ramenée à un appel d'indexation. Sinon une taille périmée décide pour toujours si un fichier est embarqué. Défaut déjà présent en mode direct, à l'échelle d'une session. |
| `_upgradeAttempted`, posé avant le chargement et jamais remis | `src/llm/index.ts:158-166` | Remis à faux si le chargement échoue. Sinon un échec unique laisse le LLM en repli jusqu'à l'arrêt du daemon. |
| Table `modelId` vers `Embedder`, une par isolat (`getEmbedder`, livrée par le commit `1898e78`) | `src/embeddings/embedder.ts:86-103` | Dans le daemon elle tient des embedders distants (§5.4). `createEmbedder` n'a qu'un appelant, `getEmbedder` (`embedder.ts:96`). MESURÉ : `Grep 'createEmbedder\(' src/`, 2 lignes, la définition et cet appel. |
| Connexion `global.db` | `src/embeddings/store.ts:47` | Une par isolat, fermée à l'arrêt. |
| Viewer, Log Hub | `src/viewer/server.ts:52-62`, `src/loghub/log-server.ts:36-46` | Worker hôte unique (§5.5). |
| Serveur de progression, port 3334, utilisé par `global_init` seulement | `src/viewer/progress.ts:16`, `src/commands/global/global-init.ts:238` | `global_init` exclusif (§5.1). |

La carte `749334ac` refait cet inventaire sur tout `src/` avant le code : la liste ci-dessus vient d'une recherche des déclarations de module (`Grep '^(let\|var) \|^const \w+ = new (Map\|Set\|WeakMap)' src/`), pas d'une lecture de chaque fichier.

### 2.3 Autres faits

| Fait | Étiquette |
|---|---|
| Le transport stdio est créé en un seul endroit, `src/server/mcp-server.ts:53-63` ; `handleToolCall(name, args)` ne reçoit rien du client. | DÉDUIT |
| `aidex_query` est synchrone et réindexe jusqu'à 3 fichiers périmés (`src/commands/query.ts:137-167`) ; `update()` rend `success: false` sur erreur au lieu de lever (`src/commands/update.ts:325-334`), donc les trois tentatives s'enchaînent. | DÉDUIT |
| `init` écrit tous les fichiers dans une seule transaction (`src/commands/init.ts:611-638`). | DÉDUIT |
| Quatre sites lancent une mise à jour d'embeddings sans l'attendre : `src/commands/update.ts:314` et `:385`, `src/commands/note.ts:187`, `src/commands/task.ts:356`. | MESURÉ : `Grep '^\s*void \w+' src/`, 4 lignes hors `viewer/server.ts:3024` (code de page) |
| `query()` appelle `update()` et `remove()` (`src/commands/query.ts:156-157`) : une lecture peut donc lancer une tâche de fond. | DÉDUIT |
| 20 ouvertures `new Database(` dans `src/`, dans 9 fichiers. | MESURÉ : `Grep 'new Database\(' src/`, 20 lignes |
| Tout modèle passe par `createEmbedder` et l'interface `Embedder` à deux méthodes (`src/embeddings/embedder.ts:13-19,50`). | DÉDUIT |
| L'indexation d'embeddings en lot tourne dans un processus enfant (`src/commands/init.ts:39-55`). | DÉDUIT |
| Le rerank LLM passe par `await fetch` (`src/llm/reranker.ts:95`). | DÉDUIT |
| Seuls les chemins CLI passent `exitOnLastClientClose`. | MESURÉ : `aidex_query exitOnLastClientClose`, 5 occurrences, `run-tool.ts` et `viewer/server.ts` seulement |
| Le Log Hub écoute sur `0.0.0.0` sans authentification et `/blob` écrit à un chemin arbitraire (`src/loghub/log-server.ts:25,213-274`). | DÉDUIT, carte `32fa4620` |
| L'arrêt actuel ne ferme ni `global.db` ni le modèle (`src/index.ts:534-538`). | DÉDUIT |

Mesures reprises des cartes `fee5dabb`, `36a1d0a2` et `613186f9` :

- tree-sitter, better-sqlite3 (WAL) et onnxruntime fonctionnent dans des `worker_threads`.
- **Coût d'un worker du pool, mesure du lot 4** (RAPPORTÉ, Kleos #70323 ; Node 22.11, Windows, `Get-Process`, WS et privé). Un worker vivant et complet (`tools.js`, `global.db` et son schéma, vec0, port vers les workers de modèle) : 40 Mo WS et 46 Mo privés pour le premier, 34 à 35 Mo WS et 44 Mo privés pour chacun des suivants. Le créer prend 287 à 329 ms. Un appel dure 2,6 à 3,5 ms en régime ; un worker absorbe environ 314 appels par seconde, quatre workers 3,3 fois plus. Le passage d'un appel au worker par `postMessage` coûte 0,02 à 0,5 ms : négligeable.
- **Chiffres retirés.** Les versions précédentes de ce document donnaient « 23 Mo pour le premier worker, 80 Mo à quatre » (carte `fee5dabb`) puis « 79 Mo avec un, 81 Mo avec quatre ». Ces mesures portaient sur des workers morts : un `worker_thread` qui annonce qu'il est prêt sans écouter son port parent sort seul, et sa mémoire est rendue avant la lecture. Le coût réel par worker est environ dix fois plus haut (RAPPORTÉ par le lot 4, qui a reproduit l'écart : 5 Mo sans écoute du port, 136 Mo avec, tout le reste égal). Le verdict de `fee5dabb` sur les addons natifs n'est pas touché : il reposait sur des parses et des requêtes rendus par les workers, donc exécutés (DÉDUIT).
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
   +-- pool court          : 2 à N workers, lectures et écritures
   +-- workers longs       : un worker éphémère par tâche longue
   +-- worker de recherche : aidex_search, sans modèle
   +-- workers de modèle   : un par modèle d'embeddings, inférence seule
   +-- worker hôte         : viewer, settings, Log Hub
```

Nouveaux modules : `src/daemon/` (`main`, `protocol`, `session`, `router`, `pool`, `worker`, `model-worker`, `remote-embedder`, `control`) et le crate `relay/`. `src/index.ts` gagne `daemon run|status|stop|restart`.

## 4. Protocole entre relais et daemon

### 4.1 Transport et découverte du port

**DÉCISION : TCP `127.0.0.1`, port attribué par l'OS, publié dans un fichier d'état.** Le daemon écrit `~/.aidex/daemon/<racine8>.json` par écriture atomique après `listen` : `pid`, `started_at_ms`, `instance` (32 octets aléatoires), `port`, `code_root`, `build_id`, `proto_min`, `proto_max`.

**Racine de code et `<racine8>`, définition normative pour les deux implémentations.**

- La racine de code est le chemin canonique du dossier `build`, celui qui contient `index.js`. Ce n'est pas la racine du dépôt : une installation par npm n'a pas de dépôt, et `--entry` peut désigner un build placé n'importe où.
- Écriture du chemin : celle de `fs.realpathSync.native` côté daemon (`canonicalCodeRoot` dans `src/daemon/state-file.ts`), celle de `canonicalize` sans le préfixe `\\?\` côté relais. Sous Windows : lettre de lecteur, antislashs, casse du disque.
- `<racine8>` : les 8 premiers caractères hexadécimaux, en minuscules, du SHA-256 des octets UTF-8 de ce chemin.
- Vecteur : `C:\Users\x\AiDex\build` donne `9096ec6b`. MESURÉ : `printf '%s' 'C:\Users\x\AiDex\build' | sha256sum | cut -c1-8` rend `9096ec6b`.
- SUPPOSÉ : les deux fonctions rendent la même chaîne pour tout chemin (jonction, lecteur réseau, nom 8.3). Une divergence rendrait le daemon introuvable pour ses relais ; un test croisé sur le poste est à ajouter au lot du relais.

**Format du fichier d'état.**

- JSON sur une ligne. Le relais lit quatre champs : `pid` (entier), `started_at_ms` (entier, millisecondes depuis 1970), `instance` (chaîne), `port` (entier). Les autres champs servent au diagnostic et à `daemon status`.
- `instance` est une chaîne opaque, comparée en égalité de chaîne ; le daemon écrit 32 octets aléatoires en base64url sans padding.
- Écriture atomique : fichier temporaire dans le même dossier, puis renommage. Un fichier illisible ou incomplet vaut un fichier périmé.
- Publication : après `listen` ET après que le premier worker a chargé les addons natifs (§6.1). Un daemon qui ne peut pas servir ne se publie pas.

| Option | Coût | Risque | Verdict |
|---|---|---|---|
| A. Dix ports candidats sondés en parallèle (Koryphaios) | élevé : 755 lignes de `discovery.rs` là-bas (MESURÉ : `wc -l`) | collisions de ports, règle « le plus bas gagne » à tester | écarté |
| **B. Port de l'OS publié dans un fichier d'état** | faible | courses sur le fichier, traitées ci-dessous | **retenu** |
| C. Port fixe unique | minimal | bloque un second compte ou une seconde racine | écarté |
| D. Pipe nommé | moyen | libuv ne fixe pas le descripteur de sécurité (nodejs/node#47086) | écarté par la carte |

Force décisive : un second daemon est correct (§2.1), donc le port n'a pas à servir de verrou d'instance.

**Identité du daemon.** Node n'a pas d'API d'heure de création de processus. RAPPORTÉ par le challenger : `performance.timeOrigin` et `Get-Process StartTime` diffèrent de 19,87 ms, donc une comparaison stricte échoue toujours. Deux preuves distinctes remplacent le `pid_start` de Koryphaios :

- qui écoute : `CHALLENGE` porte `instance`, couvert par le MAC ; le relais exige qu'il égale celui du fichier ;
- quel processus arrêter : le relais compare l'heure de création lue dans le noyau à `started_at_ms`, avec une tolérance de 2 s. Le daemon calcule `started_at_ms` comme `Date.now()` moins `process.uptime()`, arrondi à la milliseconde (`src/daemon/main.ts`, DÉDUIT).

**Cas à l'ouverture, côté relais :**

| Fichier d'état | PID | Connexion (300 ms) | Action |
|---|---|---|---|
| absent | | | course de lancement (§6.1) |
| présent | mort | | fichier périmé : course de lancement |
| présent | vivant | acceptée, `instance` égal | session |
| présent | vivant | acceptée, `instance` différent ou MAC faux | course de lancement |
| présent | vivant | refusée ou sans réponse | « PID vivant, écoute fermée » : PID réutilisé ou daemon en fin de vie ; course de lancement, le nouveau daemon réécrit le fichier |
| présent | vivant | acceptée, pas de `CHALLENGE` pendant 30 s, **à une reconnexion** | daemon muet : arrêt du PID après contrôle de `started_at_ms`, puis course de lancement |
| présent | vivant | acceptée, pas de `CHALLENGE`, **au démarrage de la session** | aucun arrêt de PID ; repli sur le serveur direct à la fin de la fenêtre de 10 s (§6.2) |

`instance` est comparé sur `CHALLENGE` avant l'envoi d'`AUTH` : s'il diffère, le relais ferme la connexion sans avoir envoyé un octet d'authentification.

Le relais ne tente jamais une connexion sans délai : le piège Windows des 2 s (RAPPORTÉ, Koryphaios) est borné à 300 ms.

**Propriété du fichier d'état.** Un daemon retire son fichier au DÉBUT de toute sortie (inactivité, arrêt demandé, build périmé), avant de fermer quoi que ce soit, et seulement si `pid` et `instance` y sont encore les siens. Il ne supprime jamais le fichier d'un autre. Lire puis supprimer n'est pas atomique : la fenêtre restante coûte un daemon de trop, qui se retire seul (§6.1).

### 4.2 Trames

Longueur `u32` little-endian, un octet de type, charge UTF-8. **La longueur compte l'octet de type et la charge** : elle vaut la taille de la charge plus 1, et une trame occupe 4 octets plus cette longueur (`write_frame` dans `relay/src/frame.rs`, `encodeFrame` dans `src/daemon/protocol.ts`, DÉDUIT). Une longueur nulle est une violation de protocole. Charge maximale 16 Mio, 64 Kio tant que le pair n'a pas prouvé la clé.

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
| `0x20 CONTROL` | CLI vers daemon, à la place de `HELLO` | `{op: "status" \| "stop"}` |
| `0x20 CONTROL` | daemon vers CLI, réponse | `status` : `{ok: true, ...}`, champs au §6.5 ; `stop` : `{ok: true, stopping: true}` |

Après sa réponse `CONTROL`, le daemon ferme la connexion. Une opération inconnue reçoit `ERROR control_invalid`.

Ordre des refus (`onAuth` et `onFirstFrame` dans `src/daemon/server.ts`, `parseHello` dans `src/daemon/session.ts`, DÉDUIT) :

- avant la vérification du MAC du relais, toute anomalie ferme la connexion sans trame `ERROR` : un `ERROR` serait un oracle pour qui sonde le port ;
- `proto_mismatch` n'est émis qu'après un MAC valide, quand aucune version n'est commune, ou quand `HELLO.proto` diffère de `AUTH_OK.proto` ;
- tout autre refus de `HELLO` est `hello_invalid` : charge illisible, `code_root` différent, `cwd` non absolu, `tools_disable` mal typé, ou une trame qui n'est ni `HELLO` ni `CONTROL`.

Codes d'`ERROR` : `proto_mismatch`, `hello_invalid`, `session_limit`, `shutting_down`, `control_invalid`.

### 4.3 Authentification

**DÉCISION : HMAC-SHA256 mutuel sur nonces, clé de 32 octets dans `~/.aidex/daemon.key`, sans scellement des trames en version 1.**

Un client non authentifié obtiendrait la lecture et l'écriture de tous les index, et `aidex_screenshot`. Un faux daemon pourrait renvoyer des résultats d'outil forgés dans le contexte d'un agent. Les deux sens sont donc prouvés ; le relais n'envoie `HELLO` qu'après le MAC du daemon ; les MAC couvrent la transcription.

**Formule des MAC**, telle que le relais l'implémente (`mac`, `relay_mac` et `verify_daemon_mac` dans `relay/src/auth.rs`, DÉDUIT) :

```
mac(role, parts) = base64url_sans_padding(
    HMAC-SHA256(clé, "aidex-daemon-v1|" + role + "|" + parts.join("|")) )
h(x) = base64url_sans_padding( SHA-256(x) )

AUTH.mac    = mac("relay",  [daemon_nonce, relay_nonce, h(CHALLENGE), proto_min, proto_max])
AUTH_OK.mac = mac("daemon", [relay_nonce, daemon_nonce, h(CHALLENGE), h(AUTH), proto])
```

- `clé` : les 32 octets obtenus en décodant les 64 caractères hexadécimaux du fichier de clé, jamais les 64 caractères eux-mêmes (`parse_key` dans `relay/src/auth.rs`).
- Nonces : 32 octets aléatoires, transmis en base64url sans padding ; ils entrent dans le message signé sous leur forme texte.
- `proto_min`, `proto_max`, `proto` : en décimal.
- `h(CHALLENGE)` et `h(AUTH)` portent sur les octets exacts de la charge reçue, MAC compris pour `AUTH`. **Le daemon garde donc les octets bruts de `CHALLENGE` tel qu'il l'a émis et de `AUTH` tel qu'il l'a reçu** ; il ne les resérialise jamais avant de les hacher. Même contrainte côté relais.
- Vérification en temps constant des deux côtés.

Un fichier de vecteurs partagé fait foi pour les deux implémentations : `relay/tests/vectors/auth-v1.json` (clé, nonces, charges brutes, MAC attendus). Le test Rust et le test Node le lisent tous les deux ; une divergence entre les implémentations se voit là, pas en intégration.

**La clé.**

- Format du fichier : 64 caractères hexadécimaux, soit 32 octets.
- Seul le relais la crée : fichier temporaire au nom aléatoire puis lien dur vers le nom final, qui échoue si la cible existe ; le perdant d'une course relit la clé du gagnant.
- Windows : `CreateFileW` avec un descripteur de sécurité protégé, avant le premier octet.
- **Node n'a pas d'API d'ACL.** Sous Windows le daemon ne peut donc pas auditer la DACL : le relais est le seul gardien, il la vérifie à chaque ouverture, avant de lire la clé. Sous POSIX le daemon vérifie le mode (`0600`) par `fs.stat` et refuse de démarrer sinon. Résidu accepté : un daemon lancé à la main sous Windows fait confiance à la DACL en place. Écarté : faire lire la DACL au daemon par `icacls`, sortie localisée et fragile.
- **Une clé exposée n'est pas réparée, elle est régénérée.** Si le relais trouve une DACL ouverte, un mode trop large, ou un propriétaire qui n'est pas l'utilisateur courant (Windows comme unix), il écrit une clé neuve, protégée dès sa création. Raison : une clé qu'un autre compte a pu lire est compromise pour tout le passé, et resserrer les droits ne retire rien à qui l'a déjà lue ni à qui tient déjà un handle ouvert. Le relais relit la clé sur disque à chaque ouverture, jamais depuis sa mémoire.
- Conséquence d'une régénération : le daemon en place garde l'ancienne clé et refuse le nouveau MAC. Le relais part en course de lancement et un daemon neuf réécrit le fichier d'état. L'ancien daemon est de trop une fois : il se retire seul selon la règle du daemon en trop (§6.1), au plus tard à l'inactivité.
- SUPPOSÉ, à vérifier dans le relais : deux relais qui régénèrent en même temps ne doivent pas laisser deux clés en circulation. Le remplacement se fait par renommage atomique ; le perdant relit la clé du gagnant avant de s'authentifier.
- Deux bornes distinctes sur une connexion entrante. **Le plafond de 16** ne compte que les connexions qui n'ont pas encore reçu `AUTH_OK` ; une connexion qui a prouvé la clé n'y entre plus. **Le délai de 9 s** court de l'acceptation jusqu'à un `HELLO` accepté ou un `CONTROL` : une connexion authentifiée qui n'envoie ni l'un ni l'autre est coupée elle aussi.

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
| `code_root` | le chemin canonique du dossier `build`, exactement la chaîne hachée pour `<racine8>` (§4.1). Le daemon la compare en égalité de chaîne à la sienne et répond `hello_invalid` si elle diffère |
| `cwd` | chemin absolu validé ; base de résolution des arguments relatifs (§5.1) |
| `tools_disable` | `null` si la variable est absente, sinon sa valeur, vide comprise |

`HELLO` ne porte pas d'identifiant de build : le daemon se compare au disque, jamais à ce qu'un relais lui dit (§6.4).

**DÉCISION : `AIDEX_TOOLS_DISABLE` est transmis par session.** `applyToolFilter` distingue « non définie » de « vide » (`src/server/tools.ts:70-77`), d'où le `null` ; elle prend la valeur en paramètre, `process.env` par défaut pour le serveur direct.

**DÉCISION : les autres variables sont globales au daemon.** `WELCOME.global_env` rend `AIDEX_SUCCESS_MODE`, `AIDEX_INIT_SUCCESS_MODE` et `AIDEX_LLM_MODEL` ; le relais écrit une ligne sur stderr si la sienne diffère. Clés LLM : `~/.aidex/llm.json` fait foi, et `daemon status` signale une configuration venue de l'environnement (§12, Q5).

### 4.5 Une connexion par session

**DÉCISION : une connexion TCP persistante par relais.** Les requêtes parallèles d'une session y sont multiplexées par leur `id` JSON-RPC ; le daemon indexe les requêtes en vol par (connexion, `id`).

**Requêtes en vol : un index, pas un compteur.** Chaque session tient l'ensemble des `id` de ses requêtes sans réponse, sous la forme du texte JSON de l'`id` (`1` et `"1"` sont distincts), dans `src/daemon/session.ts` (DÉDUIT).

- Une entrée est retirée par la réponse qui porte cet `id`, ou par une notification `notifications/cancelled` qui le vise. Un compteur fuirait : le SDK MCP n'envoie aucune réponse à une requête annulée (RAPPORTÉ par le developer du daemon), donc rien ne le décrémenterait.
- Plafond : 32 par session. La 33e requête n'est pas exécutée et reçoit l'erreur JSON-RPC `-32000`, « this call was NOT executed, retry ». Une requête dont l'`id` est déjà dans l'index ne compte pas deux fois.
- L'index est vidé à la fermeture de la session.

Deux codes d'erreur portent donc « NOT executed » : `-32000` quand le daemon refuse (plafond atteint), `-32603` quand le relais abandonne un appel resté en file (§4.6). Le texte, pas le code, dit à l'agent qu'il peut rejouer.

Un `Server` du SDK MCP par connexion, sur un `RelayTransport`, au point d'insertion `src/server/mcp-server.ts:22-51`. `initialize` et `tools/list` sont servis par le fil principal. SUPPOSÉ : le SDK accepte plusieurs `Server` et un transport sur mesure.

### 4.6 Coupure, reconnexion, rejeu d'`initialize`

**DÉCISION : le relais garde `initialize` et `notifications/initialized` et les rejoue après chaque `WELCOME`**, avec un `id` réécrit, en avalant la réponse.

- **Appel en vol à la coupure** : erreur JSON-RPC `-32603`, « aidex daemon connection lost; this call may or may not have been executed ». Jamais rejoué par le relais : `note` et `task` ne sont pas idempotents. La reprise garde donc la session, pas l'appel.
- **Appel pas encore transmis** : mis en file, 64 requêtes ou notifications au plus et 15 s au plus, puis transmis une fois. Au-delà : erreur `-32603`, « aidex daemon unreachable: this call was NOT executed, retry » ; une notification est abandonnée et journalisée. Une erreur coûte un tour d'inférence ; un appel non transmis peut attendre sans risque.
- **Ligne stdin plus grande que la taille maximale de trame** (16 Mio) : erreur JSON-RPC immédiate pour cet appel seul. La connexion et les appels en vol ne sont pas touchés, et l'appel n'entre jamais dans la file.
- **Appel dont l'écriture sur le socket a échoué** : remis en tête de file **seulement si aucun octet de la trame n'a été écrit**. Si un octet au moins est parti, l'appel est traité comme un appel en vol : erreur « may or may not have been executed ». Raison : après une écriture partielle ou un délai dépassé, l'état du socket n'est pas connu avec certitude, et un appel non idempotent ne se rejoue pas sur un doute. Trois conditions, toutes normatives :
  1. le relais écrit chaque trame directement sur le socket, sans tampon intermédiaire, et sait combien d'octets de la trame sont partis avant l'erreur ;
  2. le relais ferme la connexion après toute erreur d'écriture et ne la réutilise jamais : la suite du flux serait décalée ;
  3. le daemon n'exécute une trame qu'une fois reçue entière (`FrameReader.push` dans `src/daemon/protocol.ts`, DÉDUIT), et jette sans l'exécuter une trame incomplète restée en tampon à la fermeture de la connexion. Il ne tente jamais de resynchroniser un flux.

  L'inverse n'est pas vrai : une écriture réussie ne prouve pas l'exécution, c'est le cas « en vol » ci-dessus.
- Une trame `MCP` porte un message JSON-RPC sur une ligne, sans saut de ligne. Les requêtes en vol sont indexées par le texte JSON de leur `id` : `1` et `"1"` sont deux requêtes.
- **Identifiants de rejeu.** Le relais garde la dernière requête `initialize` et la dernière `notifications/initialized`. Après chaque `WELCOME` qui suit le premier, il envoie `initialize` avec l'`id` chaîne `aidex-relay-replay-<n>`, avale la réponse, envoie `notifications/initialized`, puis vide la file. Le daemon répond à cet `initialize` comme à tout autre : il ne reconnaît pas ce préfixe et ne lui donne aucun sens.
- `ERROR` côté relais : reçu avant `AUTH_OK`, il n'est pas authentifié et mène à une course de lancement ; après `HELLO`, `shutting_down` mène à une nouvelle ouverture, tout autre code met fin à l'ouverture.
- `WELCOME.global_env` : un objet `{NOM: valeur ou null}`.
- `BYE {"reason": "stdin closed"}` à la fermeture de stdin ; le relais sort avec le code 0.
- Écriture sur le socket : 10 s au plus.
- Reconnexion : 100 ms doublés jusqu'à 5 s, gigue de 0 à 25 pourcent.
- `PING` toutes les 15 s, `PONG` attendu en 10 s.
- Tous les délais du relais et du daemon sont comptés sur une horloge monotone. Au réveil d'une veille, un `PING` sans réponse mène à une reconnexion ordinaire.
- Pas de `tools/list_changed`.

## 5. Routage et pool de workers

### 5.1 Voies

Une seule table, totale, vérifiée par un test contre `declaredTools()`. Elle porte pour chaque outil sa voie et ses arguments relatifs au cwd. Un outil inconnu tombe en voie `write`, clé globale.

| Voie | Exécution | Outils (classement initial) |
|---|---|---|
| `read` | pool court | `query`, `signature`, `signatures`, `summary`, `tree`, `files`, `edges`, `status`, `coverage`, `links`, `global_query`, `global_signatures`, `global_status` |
| `write` | pool court, une à la fois par projet | `update`, `remove`, `describe`, `link`, `unlink`, `note`, `task`, `tasks`, `session`, `global_refresh`, `global_guideline` |
| `long` | worker éphémère ; 2 simultanés au plus ; `init` tient la voie d'écriture de son projet ; `global_init` exclusif ; `scan` ne tient aucune voie d'écriture | `init`, `global_init`, `screenshot`, `windows`, `scan` |
| `search` | worker de recherche, 8 en vol au plus | `search` |
| `host` | worker hôte unique | `viewer`, `settings`, `log` |

Classement relu dans les handlers (DÉDUIT, sous-lot 4a, `src/daemon/routes.ts:42-89`) : `tasks` est une écriture bien qu'il liste, parce qu'il ouvre la base en écriture et passe par `ensureTaskTables`, qui exécute du DDL (`src/commands/task.ts:388-390`, `:129-160`) ; `status` est une lecture, base ouverte en lecture seule (`src/server/tools.ts:1562`). Le classement de `session` et `global_guideline` reste SUPPOSÉ d'après leur nom ; celui de `scan` est tranché ci-dessous.

**DÉCISION : `scan` va en voie `long`, dans un worker éphémère, sans mécanisme nouveau.** Mesure du lot 4 (RAPPORTÉ) : `scan` est synchrone (parcours récursif), 5 à 50 ms sur un projet mais 15 à 71 s sur un dossier personnel entier, et rien dans l'appel ne distingue les deux cas ; 2 des 23 appels réels relevés dans les transcripts sont du second type. Il ne peut donc pas rester dans le pool court.

| Option | Coût | Verdict |
|---|---|---|
| **Voie `long` existante, worker éphémère** | environ 0,3 s de création par appel, soit 7 s au total sur les 23 appels relevés | **retenu** |
| Worker « lent » persistant, créé au premier scan, recyclé après 60 s, scans en file | une sixième sorte de worker, son cycle de vie et ses tests ; un scan de 5 ms attendrait derrière un scan de 71 s | écarté |

Force décisive : le volume. `scan` est retiré de `tools/list` par défaut et compte 23 appels sur toute la trace ; 0,3 s de plus par appel ne se voit pas à l'échelle d'un tour d'agent, et un mécanisme de plus se paie à chaque lecture du code. Réouverture : une trace où `scan` est appelé en rafale.

**Arguments relatifs au cwd.** Avant de transmettre un appel, le routeur rend absolus, contre le `cwd` du `HELLO`, les arguments de chemin. **La liste est dérivée des schémas déclarés, pas écrite à la main** : tout outil dont le schéma expose `path` (RAPPORTÉ : 26 des 33 outils), plus quatre arguments nommés autrement (`EXTRA_CWD_RELATIVE`, `src/daemon/routes.ts:107-112`). Un outil ajouté par un merge upstream avec un `path` est donc couvert sans que personne y pense. Un chemin de fichier relatif au projet (`file`) n'est pas touché.

| Argument | Outils | Pourquoi il est rendu absolu |
|---|---|---|
| `path` | tout outil qui le déclare | racine du projet, ou dossier à parcourir |
| `target` | `coverage` | chemin de fichier ou de dossier |
| `save_path` | `screenshot` | dossier d'écriture |
| `dependency` | `link`, `unlink` | `link` cherche l'index sous ce chemin (`validateIndex`, `src/commands/link.ts:79`), puis l'enregistre et le compare tel quel en SQL (`WHERE path = ?`, `:99-100`, `:114`) ; `unlink` supprime par la même égalité (`:148-149`). Laissé relatif, l'index serait cherché sous le cwd du daemon, et une entrée enregistrée depuis un cwd ne serait pas retrouvée depuis un autre. |

**Garde.** Un test échoue sur toute propriété de type chaîne, ou liste de chaînes, dont le nom ou la description évoque un chemin et qui n'est ni rendue absolue ni exemptée avec sa raison (`undeclaredPathProperties`, `tests/daemon-router.test.js:221`). Les exemptions sont la table `NOT_CWD_RELATIVE` (`src/daemon/routes.ts:118-134`), 15 entrées : chemins relatifs au projet (`file`, `files`, `subpath`), globs (`file_filter`, `project_filter`), noms (`init.name`, `screenshot.filename`), énumérations (`direction`, `scope`), `global_init.exclude`, `global_refresh.project` et `log.value`. Un second test tient chaque entrée des deux tables à une propriété réellement déclarée (`tests/daemon-router.test.js:263`). Depuis le sous-lot 4b, la garde échoue aussi sur toute propriété dont elle ne sait pas lire la forme de schéma (union `anyOf`/`oneOf`/`allOf`, objet, liste imbriquée), au lieu de la laisser passer (DÉDUIT, `shape`, `src/daemon/routes.ts:171-180`) ; c'est ce qui a imposé l'entrée `log.value`.

**Chemin relatif à un lecteur, refusé (sous-lot 4b).** Un argument rendu absolu qui vaut `C:` ou `C:foo` fait échouer l'appel avec une erreur qui nomme l'argument, avant tout handler (DÉDUIT, `DRIVE_RELATIVE` et `absolutize`, `src/daemon/routes.ts:210-230`). Raison : sous Windows une telle forme désigne le répertoire courant de ce lecteur dans le processus du daemon, pas dans la session, et `isAbsolute` la rend fausse, donc `resolve(cwd, valeur)` la complétait en silence par un dossier sans rapport avec la session. Le refus ne porte que sur les arguments de la liste ci-dessus.

**Limite connue, acceptée : `global_refresh.project`.** L'argument accepte un nom de projet ou un chemin, donc le routeur ne peut pas le rendre absolu sans casser le cas du nom. Le handler ne le résout pas non plus : il le compare, barres obliques normalisées, au nom puis au chemin enregistré de chaque projet (`src/commands/global/global-refresh.ts:59-65`). Un chemin relatif ne désigne donc aucun projet, et l'appel rafraîchit zéro projet sans erreur. Le serveur direct se comporte de même : ce n'est pas une régression du daemon. Recours : passer le nom du projet ou son chemin absolu.

Hors cette limite, les handlers ne reçoivent plus jamais un chemin que `resolve()` compléterait par le cwd du daemon.

**Clé de projet.** Chemin résolu, mis en minuscules sous Windows, comme `normalizeProjectPath` (`src/viewer/server.ts:74-77`). Résidu : une jonction ou un lien donne deux clés pour une base ; SQLite arbitre.

### 5.2 Écritures par projet

**DÉCISION : file d'écriture par projet dans le routeur, délais d'attente SQLite courts dans le daemon, et suivi des tâches de fond.**

1. **File.** Deux outils `write` ou `long` sur le même projet ne tournent jamais ensemble dans le daemon. Deux projets ne s'attendent pas.
2. **Tâches de fond.** Quatre sites lancent une mise à jour d'embeddings sans l'attendre : `update` et `remove` (`update.ts:314,385`), `note` (`note.ts:187`), `task` (`task.ts:356`). Comme `query()` appelle `update()` et `remove()`, une tâche de fond peut naître dans la voie `read` aussi. **La règle « pas de recyclage ni d'arrêt avec une tâche de fond en cours » vaut donc pour tous les workers, quelle que soit la voie.** Une tâche née d'une `aidex_query` ne tient aucune voie d'écriture : son embedding peut croiser celui d'un `update` du même fichier, et le dernier écrit l'emporte. Résidu accepté, l'embedding étant déjà « au mieux » dans le code (`update.ts:23-25`). Le worker enregistre ces promesses (un registre que le serveur direct ignore). Le résultat de l'appel part tout de suite ; la voie d'écriture du projet n'est rendue que quand le registre du worker est vide pour cet appel, et un worker n'est jamais recyclé ni arrêté avec une tâche de fond en cours. Sans cela un recyclage tuerait l'écriture en silence, et deux `update` du même fichier écriraient leurs embeddings dans le désordre. Coût : une écriture suivante sur le même projet attend la fin de l'embedding ; les lectures n'attendent jamais.
3. **`aidex_query`** reste en voie `read`. Quand la voie d'écriture du projet est occupée, le routeur lui passe un drapeau interne (`skipStaleReindex`, absent du schéma MCP) : elle rend son résultat avec `staleFiles`, forme que `QueryResult` porte déjà.
4. **Écrivains hors du daemon.** Une CLI, un hook, un serveur de repli ou un second daemon écrivent sans passer par la file, et `init` tient une transaction unique. Avec le `busy_timeout` de 5 s, une `aidex_query` bloquerait son worker jusqu'à 3 fois 5 s (DÉDUIT, §2.3), et le drapeau du point 3 ne voit pas ces écrivains. Dans le daemon, le délai est donc ramené à 250 ms pour la réindexation à la volée et à 1 s pour les outils `write`. À l'échéance : `aidex_query` rend son résultat avec `staleFiles`, un outil `write` rend l'erreur de verrou actuelle. Les valeurs 250 ms et 1 s sont SUPPOSÉES, à régler sur la mesure d'attente du §5.3.

   Périmètre du réglage : sur les 20 ouvertures de base du code, le lot 1 règle celles de l'index de projet (`src/db/database.ts:25`), de `global.db` (`src/db/global-database.ts:88`) et du store d'embeddings (`src/embeddings/store.ts:61,301`). Les ouvertures de `settings` et du viewer gardent 5 s : elles tournent dans le worker hôte, hors du pool court.

   **Le délai est porté par appel, pas par module (sous-lot 4b).** Le routeur calcule le délai de chaque appel (`busyMs`), et l'exécuteur le pose pour la durée de cet appel et de tout ce qu'il attend, par `AsyncLocalStorage` (`runWithBusyTimeout`, `src/db/busy-timeout.ts:15,30-32` ; appelé dans `src/daemon/worker.ts:54`, DÉDUIT ; `InThreadExecutor`, `src/daemon/executor.ts:44`, le pose aussi mais n'est plus câblé dans le daemon depuis le lot 5). Le délai d'appel l'emporte sur le réglage de module (`effective`, `src/db/busy-timeout.ts:46-49`). La première version posait un état de module, remis à zéro en fin d'appel : un appel entrelacé dans le même isolat héritait du délai d'un autre. La restriction « juste seulement pour un worker qui traite un appel à la fois » ne tient donc plus : les workers partagés des voies `search` et `host` (§5.4), qui traitent plusieurs appels en vol dans un même fil, donnent à chacun son délai.

Écarté : affinité projet vers worker ; s'en remettre au `busy_timeout` de 5 s.

### 5.3 Taille du pool

**DÉCISION : pool court de 2 à N workers, N = 4 par défaut (`AIDEX_DAEMON_WORKERS`, 2 à 16). Deux workers sont créés au démarrage. Un appel qui trouve tous les workers occupés attend en file ; un worker de plus n'est créé que si l'appel le plus ancien de la file attend depuis plus de 300 ms. Le pool revient à 2 après 60 s d'inactivité et sans tâche de fond.**

Pourquoi une file plutôt qu'une création immédiate. Créer un worker prend environ 300 ms, un appel environ 3 ms (§2.3). Créer dès que tous les workers sont occupés ferait payer 300 ms pour éviter une attente cent fois plus courte, et 34 Mo WS ou 43 Mo privés pour rien (§8). Un worker de plus ne sert que si le blocage dure plus que sa propre création : d'où le seuil. La valeur de 300 ms est SUPPOSÉE.

Pourquoi un plancher de 2 et non de 1. Avec un seul worker, l'appel d'une session attend derrière la réindexation d'une autre, 60 à 400 ms, puis jusqu'à 300 ms de création : c'est exactement ce que la décision 3 de l'opérateur interdit. Avec deux, il faut deux blocages simultanés pour qu'une session attende. Le prix est un worker, 34 Mo WS et 43 Mo privés (§8). Réouverture dans les deux sens : `daemon status` rend le compteur d'attentes en file (nombre, attente maximale, attentes de plus de 50 ms) ; s'il reste à zéro avec un seul worker, le plancher redescend à 1.

- Pire attente en voie courte : 300 ms de seuil plus 300 ms de création, soit 600 ms, quand tous les workers sont pris par des blocages longs (DÉDUIT). Les blocages longs de cette voie sont une réindexation de 400 ms, ou 3 fois 250 ms face à un écrivain externe (§5.2).
- Les tâches de plusieurs secondes n'entrent jamais dans ce pool : voie `long`.
- La demande réelle de concurrence n'est pas mesurée (§9). N, le plancher et le seuil se recalibrent sur le compteur d'attentes, pas sur une intuition.

**État livré par le sous-lot 4b (commit `86c4d5e`).** Constantes de `POOL_DEFAULTS` et `WORKER_CEILING` (`src/daemon/pool.ts:12-26`, DÉDUIT par lecture). **Aucune de ces valeurs n'est mesurée : toutes sont SUPPOSÉES.**

| Constante | Valeur | Effet à l'échéance |
|---|---|---|
| Plancher, plafond par défaut | 2, 4 | les 2 workers du plancher sont prêts avant que le daemon ouvre son port (`pool.start()`, `src/daemon/main.ts:76`) |
| `AIDEX_DAEMON_WORKERS` | entier de 2 à 16 | règle le plafond seulement, pas le plancher. Absente ou vide : 4. Toute autre valeur (hors bornes, décimale, texte) : 4, plus une ligne sur stderr du daemon (`parseWorkerCeiling`, `pool.ts:28-37` ; `main.ts:66-67`) |
| Seuil de création | 300 ms | un worker de plus, un seul à la fois, quand l'appel le plus ancien de la file a attendu ce délai (`armSpawn`, `pool.ts:540-555`) |
| Retour au plancher | 60 s | un worker au-dessus du plancher, sans appel ni tâche de fond, est terminé (`becameIdle`, `pool.ts:517-530`) |
| Borne par appel d'outil | 60 s | voir ci-dessous |
| Démarrage d'un worker | 30 s | sans message `ready`, le worker est terminé (`WorkerBootTimeout`, `pool.ts:40,85-88`) ; si le pool n'en a aucun autre, les appels en file échouent (`pool.ts:455-460`). Au démarrage du daemon, voir §6.1 pour le code de sortie |
| Recul entre deux démarrages ratés | double à chaque échec à partir de 600 ms, 30 s au plus | la création sur file d'attente attend ce recul depuis le dernier échec, un démarrage réussi le remet à zéro ; le remplacement du plancher ne l'attend pas (`maxStartBackoffMs`, `pool.ts:22-23` ; `nextStartAt`, `:533-537` ; `ensureFloor`, `:404-408` ; ajouté par `4a6b4b0`) |
| Attente des tâches de fond d'un worker arrêté sur délai | 30 s | `backgroundWaitMs`, `pool.ts:21,193-204` ; voir « Plafond » ci-dessous |
| Attente à la fermeture | 10 s | §6.3 |

**Borne de 60 s par appel d'outil, pool court.** Un appel des voies `read` ou `write` sans réponse après 60 s rend une erreur qui nomme l'outil et le délai (`<outil> did not answer within 60000 ms; its worker was stopped`), et son worker est terminé (`WorkerSlot.run`, `pool.ts:150-157`). Aucune voie n'est retenue : la promesse de tâche de fond de l'appel se résout à la fin du fil, et le routeur rend de toute façon la voie d'écriture du projet au bout de 30 s (`holdForBackground`, `router.ts:234-247`). Le worker est recréé si le pool passe sous le plancher (`ensureFloor`, `pool.ts:404-408,506-509`), et `daemon status` compte l'événement (`timeouts`, distinct de `crashes`). Sans cette borne, un handler bloqué tiendrait un worker du pool et la voie d'écriture de son projet jusqu'à l'arrêt du daemon.

Les autres voies et la portée de cette borne, DÉDUITES du code :

- **La voie `long` a ses propres bornes, par outil (lot 5).** Le routeur calcule le délai de l'appel (`callTimeoutOf`, `src/daemon/routes.ts:98-104`, appelé en `src/daemon/router.ts:196`) et le worker éphémère l'applique (`slot.run(call, call.timeoutMs)`, `pool.ts:637`). Valeurs SUPPOSÉES, non mesurées : `screenshot` 200 s plus la valeur de son argument `delay`, comptée jusqu'à 60 s (`SCREENSHOT_TIMEOUT_MS`, `timeoutPlusSeconds: { arg: 'delay', max: SCREENSHOT_MAX_DELAY_SECONDS }`, `routes.ts:26-27,33,36,75-80`) ; `windows` 60 s (`WINDOWS_TIMEOUT_MS`, `routes.ts:34,81`). **`scan`, `init` et `global_init` restent sans borne** (`routes.ts:73-74,82`, aucun `timeoutMs`) : un `init` ou un `scan` de dossier personnel dépasse légitimement toute borne fixe (§5.1). Conséquence : un de ces trois appels bloqué tient sa place parmi les 2 tâches longues, et `init` la voie d'écriture de son projet, jusqu'à l'arrêt du daemon.
- **Les voies `search` et `host` sont bornées autrement : l'appel rend, le worker reste.** `search` 150 s (`SEARCH_TIMEOUT_MS`, au-dessus de la borne d'embedding de 120 s plus 10 s de rerank), `viewer`, `settings` et `log` 30 s (`HOST_TIMEOUT_MS`) (`routes.ts:37-40,84-88` ; SUPPOSÉES). À l'échéance, la session reçoit `<outil> did not answer within <n> ms; its lane was released, the worker keeps running` et la voie du routeur est rendue ; le worker partagé n'est pas terminé, parce qu'il porte l'état de toutes les sessions (`SharedWorkerExecutor.run`, `pool.ts:698-728`). L'appel abandonné continue dans ce fil (§6.7).
- **La borne du pool déroge à la règle du §5.2**, « jamais arrêté avec une tâche de fond en cours » : après son attente de 30 s (ci-dessous), terminer le worker coupe les tâches de fond laissées par ses autres appels (`stopAfterOtherWork`, `pool.ts:193-204`). Un embedding de fond peut donc être perdu sur un délai dépassé. Résidu accepté au même titre que celui du §5.2 : l'embedding est « au mieux ».

**Plafond : un seul dépassement, borné.** Un worker arrêté sur délai n'est pas terminé tout de suite : il attend d'abord les tâches de fond de ses autres appels, 30 s au plus (`stopAfterOtherWork`, `pool.ts:193-204`). Il cesse pourtant de compter comme vivant dès l'échéance (`alive`, `pool.ts:118-120`, faux dès `stopping`), et `ensureFloor` ne compte que les vivants (`pool.ts:404-408`, appelé en `:508`) : si les vivants passent sous le plancher, le remplaçant est créé à l'instant, sans regarder le plafond. Pendant cette attente, le nombre de fils du pool peut donc dépasser le plafond, d'un fil par worker en arrêt, 30 s au plus (DÉDUIT ; cas le plus simple : `AIDEX_DAEMON_WORKERS=2`, un délai dépassé donne 3 fils). C'est le seul chemin qui dépasse le plafond : la création sur file d'attente compte aussi les workers en arrêt, toujours membres jusqu'à leur sortie (`armSpawn`, `pool.ts:540-555` ; `onExit`, `:468-477`).

**Compteur d'attentes.** `daemon status` rend, sous `pool`, `queuedCalls`, `maxWaitMs` et `waitsOver50Ms` (`pool.ts:291-293,498-503`), plus les fils vivants prouvés par un aller-retour (`alive_threads`, `main.ts:129`). C'est l'instrument de la réouverture du plancher annoncée plus haut.

### 5.4 Workers de modèle, worker de recherche, éviction

**DÉCISION : un worker par modèle, pas une table de modèles dans un seul worker.** La mémoire ne se rend qu'en terminant le fil (MESURÉ, `613186f9`).

**DÉCISION : la couture est `createEmbedder`.** Dans tout worker du daemon, `createEmbedder(model)` rend un `Embedder` distant qui envoie les textes au worker du modèle par `MessagePort`. Aucun autre isolat ne charge de modèle ; `pipeline.ts` et `search.ts` restent inchangés ; une recherche sur des projets de modèles différents fonctionne sans cas particulier. La table `modelId` vers `Embedder` existe déjà (`getEmbedder`, commit `1898e78`) et `createEmbedder` n'a qu'un appelant : la couture tient en un point.

**Worker de recherche.** `aidex_search` s'y exécute, sans modèle, 8 en vol au plus : une recherche n'attend jamais le rerank d'une autre.

**État livré par le lot 5 (commit `498f0a4`) : plus aucun appel d'outil ne s'exécute dans le fil du daemon.** Câblage réel (`src/daemon/main.ts:70-74,87`, DÉDUIT) :

| Voie | Exécuteur |
|---|---|
| `read`, `write` | pool court (`Pool`) |
| `long` : `init`, `global_init`, `screenshot`, `windows`, `scan` (`src/daemon/routes.ts:73-82`) | un worker éphémère par appel (`EphemeralExecutor`), terminé quand l'appel et ses tâches de fond sont finis (`pool.ts:585-665`) |
| `search` : `search` | worker de recherche partagé (`SharedWorkerExecutor`, `main.ts:73`) |
| `host` : `viewer`, `settings`, `log` | worker hôte partagé, une seconde instance distincte (`main.ts:74`) |

`SharedWorkerExecutor` (`pool.ts:680-777`, DÉDUIT) : un seul worker, créé au premier appel, recréé au premier appel qui suit sa mort ou un démarrage manqué, jamais retiré tant que le daemon tourne, et qui accepte plusieurs appels en vol à la fois. Les recherches lentes (rerank d'environ 4 s, RAPPORTÉ par le message du commit) tournent donc ensemble dans le worker de recherche sans tenir le pool court ; un test le fige (`tests/daemon-pool.test.js`, trois recherches sur un même fil pendant qu'un `aidex_status` d'une autre session répond). Chaque appel de ces deux voies est borné, 150 s et 30 s, et libère sa voie à l'échéance sans arrêter le worker (§5.3). Les plafonds du routeur (8 recherches, un appel `host` à la fois) tiennent depuis le sous-lot 4a. `daemon status` rend le fil de chacun (`search_worker`, `host_worker`, prouvés par un aller-retour, `main.ts:131-132`).

La décision 3 de l'opérateur (aucune session n'attend une autre, §1) est donc tenue pour ces deux voies aussi : l'écart transitoire du sous-lot 4b est levé.

**Chaque worker d'outils passe ses embeddings par les workers de modèle.** À sa création, tout worker du daemon (pool, éphémère, recherche, hôte) reçoit un `MessagePort` vers le `ModelManager` et pose l'`Embedder` distant (`src/daemon/worker.ts:43-47` ; `connectModels`, `main.ts:70`). Le fil principal pose aussi la fabrique distante (`main.ts:64`), mais n'exécute plus aucun outil.

**Borne de 120 s par requête d'embedding, 600 s pour le chargement du modèle (SUPPOSÉES, non mesurées).** Deux délais distincts depuis le lot 5 (`requestTimeoutMs` 120 000 et `loadTimeoutMs` 600 000, `src/daemon/model-manager.ts:37-38`, DÉDUIT) : le chargement d'un modèle est borné à 600 s (`:113-119`), l'inférence d'une requête à 120 s (`:232-236`). À l'échéance de l'un ou de l'autre, le worker de modèle est terminé ; le prochain appel sur ce modèle en crée un neuf, et les autres requêtes en vol sur ce worker tombent avec lui. La séparation retire l'ancienne contrainte « 120 s au-dessus d'un chargement à froid plus un lot ». La borne d'inférence dépasse toujours celle de 60 s du pool : un appel `read` ou `write` bloqué sur un embedding est coupé par son worker d'outils avant que le worker de modèle ne le soit.

**Défaut corrigé au sous-lot 4b (RAPPORTÉ, message du commit `86c4d5e`).** Sur un port partagé, l'attente et la numérotation des requêtes étaient tenues par modèle : deux modèles en vol sur le même worker d'outils pouvaient recevoir les vecteurs l'un de l'autre. L'état est maintenant unique par port.

**Éviction, par inactivité :**

| Paramètre | Rôle | Défaut proposé |
|---|---|---|
| `model_idle_sec` | un worker de modèle sans requête depuis ce délai est terminé | 900 |
| `batch_texts_threshold` | au-delà, le worker est marqué « gonflé » | 8 |
| `inflated_idle_sec` | un worker gonflé est terminé après ce délai sans requête | 60 |
| `max_model_workers` | garde-fou | 3 |

Un worker en cours d'inférence n'est jamais terminé. Seuils 8 et 60 SUPPOSÉS.

**Terminer le fil rend la mémoire.** RAPPORTÉ par le developer du lot 3, vrai `jina-code` dans un worker : WS du processus de 1436 Mo à 50 Mo après `worker.terminate()`, puis 3 à 5 Mo de plus par cycle de création. La décision 5 de l'opérateur tient : pas de processus enfant pour les modèles. La dérive de 3 à 5 Mo par cycle est bornée en pratique par l'arrêt du daemon à l'inactivité ; `daemon status` rend le nombre de cycles pour qu'elle se voie.

**DÉCISION : ces quatre valeurs sont des constantes, sans variable d'environnement ni clé de `~/.aidex/llm.json`.** Elles restent des paramètres du constructeur de `ModelManager`, pour les tests seulement. Raisons : un réglage que personne ne tournera est une constante ; deux des quatre valeurs sont encore supposées, donc les figer dans une surface de configuration reviendrait à promettre un contrat sur un chiffre non mesuré ; et sur ce fork, changer une constante coûte un build, que le daemon prend seul (§6.4). Réouverture : une mesure qui montre qu'un poste a besoin d'une autre valeur que les autres.

**DÉCISION : « gonflé » est collant.** Un worker qui a traité un appel de plus de 8 textes garde le délai court jusqu'à sa terminaison, même si toutes ses requêtes suivantes sont unitaires. C'est voulu : la mémoire prise par un lot ne redescend pas tant que le fil vit (MESURÉ, `613186f9`), donc l'état « gonflé » décrit la mémoire du worker, pas sa dernière requête. Seule la terminaison le remet à zéro.

**DÉCISION : une éviction pour faire place attend la fin du `terminate()` de l'ancien worker avant de créer le nouveau**, 2 s au plus, après quoi la création part quand même. Raison : le plafond `max_model_workers` est un garde-fou de mémoire ; laisser l'ancien worker (jusqu'à 1436 Mo) et le chargement du nouveau se recouvrir défait ce garde-fou au moment exact où il sert. L'attente est petite devant le rechargement du modèle, 0,4 à 0,6 s. Ce chemin n'est pas atteint aujourd'hui : le plafond vaut la taille du registre, 3 modèles. Si tous les workers sont occupés au plafond, la demande échoue avec une erreur explicite plutôt que d'attendre.

**DÉCISION : pas de façade distante du store.** Ouvrir `global.db` et charger vec0 dans un worker coûte environ 1 Mo (RAPPORTÉ, lot 3). Chaque worker du pool les ouvre donc lui-même ; seule l'inférence est distante, par `createEmbedder`.

Écritures dans `global.db` : courtes, depuis plusieurs workers, arbitrées par le délai de 1 s du §5.2 ; pas de file dédiée en version 1.

L'indexation d'embeddings en lot reste dans le processus enfant existant.

### 5.5 Worker hôte

`viewer`, `settings` et `log` gardent un état de module et ouvrent les ports 3333 et 3335. Ils vont au même worker partagé (`SharedWorkerExecutor`, §5.4), livré au lot 5 : créé au premier appel, recréé s'il meurt, jamais retiré tant que le daemon tourne. Deux sessions partagent donc un seul Log Hub et un seul viewer. Le viewer lancé par la CLI reste dans son propre processus.

- Le daemon n'appelle jamais `startViewer` avec `exitOnLastClientClose`, et le viewer démarre dans le worker hôte, pas dans le fil principal ni dans le pool ; un test de câblage le fige (`tests/daemon-pool.test.js:1054-1070`).
- **Un seul viewer, qui bascule** (décision de l'opérateur), dans le daemon comme en stdio direct. Un démarrage pour un autre projet ferme l'état du précédent (watcher, diffusion différée ou en vol, clients WebSocket, base) et rebinde le même port ; les démarrages et la fermeture demandée par l'outil passent un par un, et un statut git est abandonné au bout de 10 s (projet alors rendu sans dépôt). Une page qui se reconnecte en nommant un autre projet, ou aucun, reçoit `projectChanged` et se recharge, sans pouvoir lire ni écrire le projet servi (`src/viewer/server.ts`, test `tests/viewer-switch.test.js`). Un port tenu par un autre processus n'est pas repris : la réponse reste « already in use ».
- **Viewer : contrôle de `Host` et d'`Origin`.** Toute route HTTP et tout handshake WebSocket dont le `Host` n'est pas `localhost:<port>` ou `127.0.0.1:<port>` reçoit 403 ; le WebSocket n'accepte en plus que l'`Origin` de ses propres pages, ou aucune (client non navigateur) (`src/viewer/server.ts`, test `tests/viewer-origin.test.js`).
- **Log Hub : `127.0.0.1` et `/blob` confiné à son dossier par défaut**, par la carte `32fa4620`, prérequis du lot daemon. Le confinement supprime aussi la lecture de `process.cwd()` (MESURÉ : `git grep -n process.cwd -- src/loghub` ne rend plus rien).
- **Arrêt : le daemon termine le worker hôte, il n'appelle ni `freeLogHub` ni `stopViewer`.** Terminer le fil ferme ses serveurs et rend leurs ports (`stop`, `main.ts:101-110`, puis `SharedWorkerExecutor.close`, `pool.ts:740-755` ; test « two sessions share one Log Hub, and stopping the daemon frees its port », `tests/daemon-pool.test.js:1072`).
- MESURÉ sur Node 22.11 (RAPPORTÉ par le message du commit `498f0a4`, mesure faite par le developer du lot 5) : dans un worker, `process.exit()` n'arrête que ce worker ; `terminate()` libère le port HTTP d'un worker en environ 9 ms. L'ancienne réserve SUPPOSÉE sur `process.exit()` est levée.

Le port 3334 n'appartient pas à cette voie : c'est le serveur de progression de `global_init` (§2.2).

## 6. Cycle de vie

### 6.1 Lancement par le relais

1. Le relais vérifie ou crée la clé.
2. Il suit la table du §4.1.
3. Course de lancement : création exclusive de `~/.aidex/daemon/<racine8>.launch`, qui contient le PID du relais gagnant. Le gagnant lance `<node> <entry> daemon run`, détaché, sans fenêtre, cwd `~/.aidex`, stdin nul, stdout et stderr ajoutés à `~/.aidex/daemon/daemon.out.log`, `CREATE_BREAKAWAY_FROM_JOB` (retiré et journalisé si refusé). **Le daemon n'hérite d'aucun handle standard du relais** : sinon il garderait ouverts, toute sa vie, les tubes de la session qui l'a lancé. Il garde le verrou jusqu'à l'ouverture de sa session, puis le supprime. Les perdants relisent le fichier d'état après 200 à 800 ms. Verrou périmé après 15 s ou PID mort.

   Le gagnant surveille le processus lancé. S'il sort avant de s'être publié, le relais le journalise, libère le verrou et relance après 100 ms doublés jusqu'à 5 s. **Exception : code de sortie 3**, par lequel le daemon dit que ses addons natifs ne se chargent pas (mauvaise version de Node). Le relais ne relance pas, écrit la cause sur stderr et passe tout de suite au repli.
4. Le relais ne lit aucun octet de stdin avant `WELCOME`.

**Point d'entrée** : `--entry`, sinon `<racine>/build/index.js` déduit de l'emplacement du binaire (`<racine>/relay/target/<profil>/aidex-relay`). La déduction ne vaut que pour un relais resté là où `cargo` l'a construit ; c'est le cas retenu par l'opérateur (§12, Q3).

**Interpréteur** : `--node`, sinon `AIDEX_NODE`, sinon `node` du PATH. L'ordre ne change pas : c'est celui de `bin/aidex`, et refuser de démarrer sans réglage casserait l'usage sans configuration d'un utilisateur dont le `node` du PATH est le bon. Deux garde-fous couvrent le cas où il ne l'est pas, comme sur le poste de l'opérateur (Node 24 dans le PATH, addons compilés pour Node 22) :

- `aidex setup` écrit toujours `--node` et `--entry` dans la configuration MCP, avec le Node qui exécute `setup`. Le `node` du PATH n'est donc atteint que par une configuration écrite à la main.
- Le daemon charge les addons natifs dans son fil principal (`main.ts:15-27,42`) puis dans les workers du plancher (`main.ts:75-85`), le tout avant de se publier. En cas d'échec il sort avec le code 3 et un message qui nomme `AIDEX_NODE`, au lieu de laisser le relais attendre 10 s. Le repli échouera lui aussi avec ce même Node : l'erreur remonte alors à Claude Code avec sa cause, ce qui vaut mieux qu'un serveur muet.
- **Code 3 contre code 1 (lot 5).** `pool.start()` distingue deux échecs du plancher (`main.ts:75-85`, DÉDUIT) : un worker **sorti avant d'être prêt** donne le code 3 (`EXIT_ADDONS`), donc le repli immédiat du relais ; un worker **simplement lent**, sans message `ready` dans le délai de démarrage de 30 s (`WorkerBootTimeout`, `pool.ts:40,85-88`), donne le code 1, donc la relance ordinaire du relais avec son recul. Raison : sur un poste chargé, une lenteur ne prouve pas un Node incompatible, et le code 3 ferait passer la session au serveur direct, sans retour au daemon (§6.2). Les 30 s sont SUPPOSÉES.

Écarté : lire dans `build/` le Node qui a compilé le TypeScript. Ce n'est pas forcément celui pour lequel `npm install` a compilé les addons, et le mode direct ne le ferait pas.

**Environnement du daemon** : celui du relais, moins `AIDEX_TOOLS_DISABLE`, `NODE_OPTIONS` et toute variable `CLAUDE_CODE_*` (comparaison insensible à la casse sous Windows). `NODE_OPTIONS` est retiré parce que la première session figerait ses options, un `--inspect` par exemple, pour tout le daemon. Les messages du daemon lui-même partent sur stderr (`console.error`, `main.ts:21,58,154`), que le relais ajoute au même journal.

**Daemon en trop (sous-lot 6c-2).** Chaque daemon relit le fichier d'état 2 s après son `listen`, puis toutes les 30 s, par une seule lecture asynchrone (`checkOwnerAfter`, `src/daemon/server.ts:49-50,526-539` ; `namesAnotherDaemon`, `src/daemon/state-file.ts:134-143`, DÉDUIT). Si le fichier nomme un autre `pid` ou une autre `instance`, il refuse tout nouveau `HELLO` (`shutting_down`), ne touche pas au fichier, et suit la séquence d'arrêt du §6.3 quand sa dernière session se ferme, ou tout de suite s'il n'en a aucune (`retire`, `server.ts:290-293,409,519-524`) ; entre-temps il sert ses sessions, correct mais dégradé (§2.1). Un build remplacé pendant ce temps l'arrête sans attendre ses sessions (§6.4). L'écoute n'est fermée que par la séquence d'arrêt, qui la garde pour `CONTROL` tant qu'un `init` reste à finir. Un fichier absent, tenu par un autre processus, illisible ou sans `pid` entier et `instance` chaîne ne nomme personne : le daemon reste en service et relit au tour suivant.

Tant qu'il lui reste des sessions, ce qui peut durer des jours, il publie l'enregistrement `<racine8>.draining.<pid>.json` (§6.3) et son `status` porte `retired: true` : `daemon status` le liste sous `draining` (`server.ts:428,522` ; `src/daemon/control.ts:235-251`). `daemon stop` sans `--force` envoie d'abord à chaque daemon retiré un `CONTROL stop` ordinaire, car seul un `init` est protégé, puis arrête le daemon actif (`control.ts:166-204`) ; si le retiré finit un `init`, la suite est celle du §6.3, et un nouveau `stop` le dit déjà en arrêt sans le redemander. `daemon stop --force` le termine comme tout daemon enregistré, muet ou non (`control.ts:213-232`). Un retrait sans `init` à finir supprime l'enregistrement en fermant l'écoute (`server.ts:490-494`).

### 6.2 Repli sur le serveur direct

**DÉCISION : repli au démarrage de la session seulement.** Sans `WELCOME` dans les 10 s, le relais lance `<node> <entry>` avec son stdio d'origine. La fenêtre de 10 s part du lancement du relais et couvre découverte, lancement, authentification et `WELCOME` ; un daemon publie son fichier d'état 0,56 à 0,84 s après son lancement (RAPPORTÉ, message du commit `01905d6`). `AIDEX_DAEMON=off` force ce chemin sans contacter le daemon. Sans binaire de relais, la configuration MCP garde la forme actuelle.

**Daemon muet au démarrage.** La détection d'un daemon muet demande 30 s, plus que la fenêtre de 10 s. Au démarrage, le relais ne tue donc rien : il se replie à 10 s. Raison : arrêter un daemon coupe toutes les sessions, et 10 s sans réponse sur un poste chargé ne prouvent pas un blocage. La détection des 30 s reste aux relais déjà connectés, à leur reconnexion.

Résidu accepté : un daemon muet auquel plus aucun relais n'est connecté n'est arrêté par personne, et chaque nouvelle session se replie après 10 s. Le recours est `aidex daemon stop` (§6.3). Chaque relais en repli écrit sa cause sur stderr.

Un serveur de repli est un écrivain externe au daemon : il relève du point 4 du §5.2.

### 6.3 Arrêt

Toute sortie ordonnée commence par rendre le daemon introuvable pour les relais : retrait de son fichier d'état s'il est encore le sien (§4.1), précédé de l'écriture de son enregistrement d'arrêt quand il doit rester visible (ci-dessous). Après un second signal, un arrêt brutal du processus ou un plantage, le daemon n'a rien retiré : le relais traite le fichier d'un PID mort comme périmé (§4.1), et le CLI supprime les enregistrements des processus morts (`control.ts:273-276`, DÉDUIT). Quand c'est le CLI qui termine un processus, il retire lui-même son fichier ou son enregistrement (`control.ts:142-143,224-229`).

- **Inactivité (sous-lot 6d)** : `AIDEX_DAEMON_IDLE_SEC` secondes sans activité (600 par défaut, 0 pour jamais ; une valeur qui n'est pas un nombre entier positif ou nul de secondes retombe à 600 avec un avertissement ; le délai est borné à 2^31-1 ms) (`parseIdleDelay`, `src/daemon/server.ts:52,56-64` ; `main.ts:68-69,140`, DÉDUIT). Est une activité : une session ouverte, un appel en cours ou en file sur une voie (`router.ts:138-140`), ou un exécuteur occupé : file ou tâche de fond du pool, worker éphémère vivant, worker partagé avec un appel ou une tâche de fond (`pool.ts:371-373,603-605,690-692`). Le daemon le constate chaque seconde, et la fermeture d'une session relance le délai (`server.ts:408,566-575`). À l'échéance, il écrit son enregistrement d'arrêt, retire son fichier d'état, laisse les connexions déjà en poignée de main, contrôle de build compris, aboutir (leur borne de 9 s au plus, les connexions plus tardives ne prolongent pas l'attente), puis se retire comme un daemon en trop (§6.1) : sans session, il suit aussitôt la séquence d'arrêt ci-dessous ; avec une session arrivée entre-temps, il la sert, refuse les suivantes et sort à sa fermeture. `daemon status` le montre `retired` dès le début de cette attente (`leaveIdle`, `server.ts:387-389,428,553-563`). L'écoute n'est fermée que par la séquence d'arrêt. Le Log Hub et le viewer ouverts par le worker hôte ne comptent pas comme activité et s'arrêtent avec le daemon. Un appel qui ne rend jamais la main à son worker le garde occupé, y compris un appel `search` ou `host` dont la voie a été libérée sur délai (§5.3, §6.7) : le daemon ne sort alors pas de lui-même (`pool.ts:114-116,690-692`).
- **Arrêt demandé.** `daemon stop` et `restart`, `SIGINT` et `SIGTERM`, un daemon retiré dont la dernière session se ferme et un build remplacé (§6.4) passent tous par la même fonction `stop` (`main.ts:59,101-110,137-138,146-153`, DÉDUIT). Le daemon refuse les nouvelles sessions, ferme sur-le-champ les sessions sans appel en vol et les autres quand leur appel se termine, attend les tâches de fond, et au bout de 10 s ferme ce qui reste (`drain`, `server.ts:477-511`). Un `init` ou un `global_init` en cours est l'exception (décision de l'opérateur) : il va au bout.
- **Arrêt pendant un `init` ou un `global_init` (sous-lot 6b).** Dès l'arrêt, le routeur refuse tout `init` ou `global_init` pas encore remis à un worker (`beginStop`, `router.ts:143-145,177-180`). S'il en reste un à finir, le daemon écrit son enregistrement d'arrêt `~/.aidex/daemon/<racine8>.draining.<pid>.json`, que seul le CLI lit, puis retire son fichier d'état : un successeur se lance donc normalement (`state-file.ts:60-62`, `server.ts:483-486`). Il refuse `HELLO` (`shutting_down`), garde l'écoute pour `CONTROL` seul et ferme les sessions au bout du drain (l'agent reçoit `-32603`, l'init continue). Les exécuteurs ferment ensuite avec la borne ordinaire, sauf les workers de ces deux outils, attendus sans borne (`EphemeralExecutor.close`, `pool.ts:651-664`). `daemon status` montre ces daemons sous `draining` (§6.5) ; `daemon stop` sans daemon actif répond `the daemon is already stopping: ...` et ne les termine pas (`control.ts:179-182`). L'attente n'a aucun plafond (décision) : la sortie est `daemon stop --force`, qui termine d'abord tout daemon enregistré à côté (en arrêt ou retiré) dont le PID appartient encore au processus de l'enregistrement (contrôle d'heure de création à 2 s près ; heure illisible : le processus est laissé vivant), puis arrête normalement le daemon actif s'il y en a un (`control.ts:166-184,213-232`). Un daemon actif qui porte lui-même l'`init` bloqué devient alors un daemon en arrêt, et un second `--force` le termine. Le CLI supprime l'enregistrement d'un processus qui n'existe plus ou dont le PID a été réattribué (`control.ts:229,267-282`). `SIGINT` et `SIGTERM` suivent le même drain, un second signal fait sortir immédiatement avec le code 1 (`main.ts:146-153`). Limite non résolue : un successeur qui reçoit un `init` du même projet bute sur le verrou SQLite, aucune voie d'écriture n'étant partagée entre processus (DÉDUIT).
- **Un `init` interrompu laisse l'index précédent (sous-lot 6a).** Une reconstruction complète vide `files` et `items` à l'intérieur de la transaction d'insertion (`clearIndexedData`, `src/commands/init.ts:608-612`, `src/db/database.ts:251-257`, DÉDUIT) : un lecteur garde l'ancien index jusqu'au commit, et un `init` coupé par `--force`, un second signal ou un plantage le laisse intact (RAPPORTÉ, message du commit `350aefa`, qui l'a mesuré sur un rebuild tué).

  Séquence livrée (`stop`, `src/daemon/main.ts:101-110`, DÉDUIT), dans cet ordre : refus des `init` non remis ; drain du serveur, 10 s au plus (`drainMs`, `server.ts:48,477-511`), qui ferme l'écoute sauf s'il reste un `init` à finir ; puis le pool, les workers éphémères, le worker de recherche et le worker hôte ferment en parallèle, 10 s au plus chacun hors `init` et `global_init` (`closeWaitMs`, `LaneExecutor.close`, `pool.ts:380-401,570-572,651-664,740-755`) ; puis les workers de modèle ; puis la fermeture du serveur, qui laisse 1 s aux réponses `CONTROL` en cours et retire l'enregistrement d'arrêt (`close`, `server.ts:578-588`) ; sortie avec le code 0. Aucun minuteur de fermeture ne retient le processus après coup (`within`, `server.ts:119-127`). Depuis le lot 5, le Log Hub et le viewer s'arrêtent avec le worker hôte qui est terminé, sans appel à `freeLogHub` ni à `stopViewer` (§5.5). Pendant sa fermeture, le pool refuse les appels encore en file (`the daemon is shutting down`), attend qu'aucun worker n'ait d'appel ni de tâche de fond, puis termine tous les workers ; à l'échéance il les termine quand même. **Les deux attentes de 10 s se suivent : le pire cas est de l'ordre de 20 s, pas de 10**, hors `init` en cours (DÉDUIT ; la seconde ne s'ouvre que si un appel ou une tâche de fond a survécu à la première). Les deux valeurs sont SUPPOSÉES. À l'échéance, un appel encore en vol et une tâche de fond en cours sont coupés : même dérogation au §5.2 que la borne de 60 s (§5.3).
- **Fermeture d'une session (sous-lot 4b).** Quand la connexion d'une session se ferme, ses appels qui attendaient encore une voie sont annulés et ne démarrent jamais (`Session.closing`, `src/daemon/session.ts:155,168-187,213`, DÉDUIT). Avant, ils restaient en file et s'exécutaient pour personne, en tenant une voie d'écriture ou une place longue. Un appel déjà remis à un worker n'est pas interrompu : il finit, et son résultat est jeté. Trois gardes du routeur complètent la règle (RAPPORTÉ, message du commit `4470ac6` ; lecture de `signal.aborted` dans `src/daemon/router.ts:39-68,150,169,173-176`) : un appel annulé dans le même tick que celui qui lui cède sa voie ne démarre pas, et un `init` annulé en attente de sa voie projet rend sa place longue.
- **`aidex daemon stop` vaut un redémarrage tant que des relais vivent, et c'est le comportement attendu.** Le daemon répond `{ok: true, stopping: true}`, ferme, et sort. Les relais des sessions ouvertes se reconnectent, l'un d'eux relance un daemon, tous rejouent `initialize`. Il ne faut pas l'empêcher : il n'y a pas de repli en cours de session (§6.2), donc un daemon qui resterait arrêté laisserait ces sessions sans outil. Le daemon ne reste arrêté que si aucune session n'est ouverte. Pour qu'une session n'utilise plus le daemon, la relancer avec `AIDEX_DAEMON=off`. `daemon restart [--force]` est un alias de `stop [--force]` (sous-lot 6e, `src/index.ts:512-518`).
- **`aidex daemon stop` face à un daemon muet** : sans réponse à `CONTROL stop` en 5 s, la commande arrête le PID du fichier d'état, après le même contrôle de `started_at_ms` à 2 s près que le relais, puis retire le fichier (`control.ts:38-41,126-146`, DÉDUIT). C'est le seul recours quand aucun relais n'est connecté (§6.2).
- **Ressources à la sortie** : workers de modèle terminés (`main.ts:107`) ; viewer et Log Hub arrêtés par la terminaison du worker hôte. `stop` ne ferme explicitement aucune base `global.db` : celles des workers tombent avec leurs fils (DÉDUIT, `main.ts:101-110`).
- Un rejet non géré du fil principal est journalisé sans sortie (`main.ts:90-92`). Un worker du pool qui meurt est remplacé sous le plancher (`pool.ts:468-477`), un worker partagé est recréé à l'appel suivant (`pool.ts:757-776`) ; l'appel en vol reçoit une erreur (`pool.ts:227-238`). Un `process.exit()` appelé par un handler n'arrête que son worker (MESURÉ par le developer du lot 5, §5.5), jamais le daemon.

### 6.4 Deux versions du build

Après `npm run build`, un daemon vivant garde l'ancien code, mais tout import paresseux (`src/server/tools.ts:3303`) et tout worker créé ensuite chargent le nouveau (DÉDUIT). Les workers de modèle sont créés et recyclés pendant toute la vie du daemon : le mélange n'est pas un cas limite.

**DÉCISION : un identifiant de build lu sur disque, et un retrait ordonné.**

- `npm run build` écrit `build/.build-id` en dernière étape, par renommage, en réessayant environ 0,9 s tant qu'un lecteur tient le fichier (`scripts/write-build-id.mjs:18-30`). Le daemon le garde en mémoire à son démarrage, lu avant de charger son code : un build arrivé pendant le chargement est vu comme un remplacement (`main.ts:40-41`). Au démarrage seulement, un fichier tenu par un autre processus est relu pendant environ 0,9 s, sans bloquer le fil ; au-delà, le daemon ne démarre pas (`readStartBuildId`, `src/daemon/build-watch.ts:12-35`, DÉDUIT).
- **Le daemon se compare au fichier sur disque, jamais à un relais** : à chaque `HELLO` avant d'ouvrir la session (refus `shutting_down` ; `CONTROL` reste servi sans contrôle ; `server.ts:289-323`), avant de créer un worker (`pool.ts:414-423,618,699`, `model-manager.ts:171-176`), et toutes les 30 s (`server.ts:51,541-546`). Un relais ancien ne peut donc pas faire sortir un daemon neuf. La comparaison est une lecture asynchrone unique : un fichier absent, tenu, illisible ou vide ne dit rien (`buildWasReplaced`, `build-watch.ts:54-66`). Tant que le fichier d'état n'est pas publié, rien n'est tenu pour périmé (`main.ts:53-61,144`). Le premier constat est retenu et déclenche l'arrêt une seule fois (`buildLatch`, `build-watch.ts:38-51`). Pendant le contrôle d'un `HELLO`, les trames qui le suivent sont retenues, une connexion fermée n'ouvre aucune session, et le départ sur inactivité attend la réponse (`server.ts:222-224,313-321,387-389`).
- Dès qu'il se sait périmé, il suit la séquence d'arrêt du §6.3, comme sur `daemon stop`, y compris s'il s'était déjà retiré (§6.1) : il retire son fichier d'état, n'accepte plus de session, garde l'écoute `CONTROL` tant qu'un `init` reste à finir (sinon la ferme), et ne crée plus aucun worker. Les workers déjà là continuent de servir jusqu'à leur fermeture : le pool sert sa file avec ceux qu'il a, et ne refuse un appel en file que s'il ne lui en reste aucun (`pool.ts:415-424`). Un appel qui exigeait un worker neuf sur une voie `long`, `search` ou `host` reçoit `the daemon build was replaced: <outil> was not started` (`pool.ts:575`). Aucun worker de modèle n'est créé non plus, même pour un rafraîchissement d'embeddings en tâche de fond ; ce refus est journalisé, parce qu'une tâche de fond avale ses erreurs (`model-manager.ts:171-176`, `src/commands/background-tasks.ts`).
- Une session sans appel en vol est fermée tout de suite ; son relais se reconnecte, lance ou rejoint le daemon neuf, rejoue `initialize`. Rien n'est perdu.
- Une session avec un appel court en vol est fermée quand il se termine (10 s au plus).
- La session d'un `init` ou d'un `global_init` est fermée au bout du drain ; son worker éphémère finit son travail avec le code qu'il a chargé, puis le daemon sort. Le processus enfant d'embeddings qu'un `init` lance après le build charge en revanche le code neuf (DÉDUIT, `init.ts:43-54,779`).
- `aidex daemon restart [--force]` est un alias de `stop [--force]` : le relais d'une session ouverte lance le daemon suivant.

Conséquence : un `npm run build` fait sortir tout daemon lancé depuis ce checkout, y compris ceux d'un run de tests en cours (§13).

Un `init` ou un `global_init` remis à l'exécuteur long compte parmi les appels à finir dès cette remise, y compris pendant la lecture du build qui précède son worker : un arrêt qui tombe à ce moment publie l'enregistrement d'arrêt et garde l'écoute, donc `daemon status` le montre et `daemon stop --force` le termine (`EphemeralExecutor.run`, `pool.ts:607-622`, DÉDUIT ; test `tests/daemon-stop-during-look.test.js`). La fermeture de l'exécuteur attend aussi cette lecture (`pool.ts:663`) ; un appel qui en sort après qu'elle a commencé est refusé (`the daemon is shutting down`).

Résidu accepté : pendant l'écriture des fichiers par `tsc`, avant le nouvel identifiant, un import tardif peut charger un fichier neuf. Les serveurs directs ont ce défaut aujourd'hui.

Limite acceptée par le team-lead : seul `npm run build` écrit l'identifiant. `npm run watch`, `npm run dev` et un `tsc` lancé à la main réécrivent `build/` sans le changer (`package.json`, scripts `watch` et `dev`) : le daemon ne se sait alors pas périmé et sert un code mélangé. Après l'un de ces trois chemins, `aidex daemon restart` est à lancer à la main.

**Coexistence (défendue par le challenger, écartée par l'opérateur, §12, Q2).** L'ancien daemon servirait ses sessions jusqu'à leur fermeture, sans jamais en couper une. L'argument est juste sur un point : un second daemon est correct. Il est rejeté comme comportement par défaut pour trois raisons. L'ancien daemon devrait continuer à créer des workers, donc à charger du code neuf sous un fil principal ancien, ce que l'identifiant de build sert à empêcher. Les sessions du poste vivent des jours : chaque build laisserait un daemon et ses modèles en mémoire. Et la séquence retenue perd peu de ce que la coexistence protège : elle laisse finir les appels courts et les `init` ; seul un autre appel de plus de 10 s en vol, un `scan` par exemple, est coupé (§6.3).

Deux clones d'AiDex : un daemon par racine.

### 6.5 `daemon status`

La réponse `CONTROL status` d'un daemon porte, après `ok: true` (`status`, `server.ts:414-437`, DÉDUIT) :

| Champ | Contenu |
|---|---|
| `pid`, `instance`, `port`, `started_at_ms`, `uptime_ms`, `code_root`, `build_id` | identité du daemon ; `build_id` est celui lu au démarrage |
| `sessions`, `in_flight` | sessions ouvertes, requêtes en vol sur elles |
| `lanes` | par voie, appels en cours et en file ; `projectsHeld` (`router.ts:125-135`) |
| `retired` | présent à `true` pour un daemon en trop (§6.1) ou parti sur inactivité (§6.3) |
| `stopping` | présent pendant un arrêt : `since_ms`, et `finishing`, liste des `{tool, path, started_at_ms, elapsed_ms}` attendus |
| `pool`, `long_workers`, `search_worker`, `host_worker`, `models` | compteurs et fils prouvés vivants par un aller-retour (`main.ts:119-134`) |

**Champs du sous-lot 6f** (commit `ff8dda5` ; `server.ts:94-97,426-427,479,535,555`, `main.ts:119-134`, DÉDUIT ; description du team-lead) :

| Champ | Contenu |
|---|---|
| `state` | `active`, `retired` ou `stopping` |
| `cause` | absente d'un daemon actif ; `surplus` ou `idle` pour un retrait ; `requested`, `signal` ou `build_replaced` pour un arrêt. L'arrêt qui suit un retrait garde la cause du retrait ; un `stop`, un signal ou un build remplacé l'écrasent |
| `pool.timeouts`, `long_workers.timeouts`, `models.timeouts` | appels au-delà de leur borne ; chacun a coûté son worker |
| `search_worker.timeouts`, `host_worker.timeouts` | appels au-delà de leur borne, qu'ils aient répondu depuis ou non ; le worker n'est jamais recyclé (§6.7) |
| `search_worker.overdue`, `host_worker.overdue` | liste des `{tool, timeout_ms, elapsed_ms}` des appels encore sans réponse, retirés à la réponse ou à la mort du worker |
| `llm_env` | `{var, source: env \| config-file}` quand la clé LLM globale vient de l'environnement, sinon `null` ; jamais la valeur ; la configuration par projet n'est pas couverte |

Il n'y a pas d'état distinct pour un build périmé : c'est `stopping` avec la cause `build_replaced`, visible tant qu'un `init` tient l'arrêt. Un build remplacé et pas encore constaté (30 s au plus) se lit `active` : `status` ne déclenche aucune vérification. Les allers-retours vers les fils partent en parallèle, pour une réponse en 2,25 s environ au pire.

Le CLI ajoute sous `draining` la réponse de chaque daemon enregistré à côté du daemon actif, en arrêt ou retiré ; un daemon qui ne répond pas y figure comme `{pid, answering: false, error}`. Sans daemon actif mais avec des enregistrements, la réponse est `{ok: true, running: false, draining: [...]}` (`statusReport` et `drainingReplies`, `control.ts:235-289`, DÉDUIT).

### 6.6 Fichiers tenus sous Windows (sous-lot 6c-1)

Sous NTFS, un autre processus qui a ouvert un fichier peut faire échouer son renommage, sa lecture ou sa suppression (`EPERM`, `EBUSY`). RAPPORTÉ (message du commit `39b10f1`) : 61 % des renommages échouent en `EPERM` face à un lecteur en boucle serrée.

- Écriture du fichier d'état : réessayée environ 0,9 s sur `EPERM`, puis levée, sans laisser de fichier temporaire (`writeStateFile`, `state-file.ts:76-108`, DÉDUIT).
- Lecture : réessayée sur `EPERM` et `EBUSY`, puis levée ; fichier absent ou non JSON : `null` (`readStateFile`, `:114-127`).
- Retrait : réessayé, puis journalisé et abandonné sans lever, pour que l'arrêt continue (`removeOwnStateFile`, `:151-165`). Un enregistrement d'arrêt qui ne peut pas être écrit est journalisé, et `daemon status` ne verra pas ce daemon (`record`, `server.ts:468-474`).
- Ces attentes bloquent le fil : elles ne servent qu'au démarrage, à la fermeture et au CLI. Les relectures périodiques font une seule lecture asynchrone, et un échec y vaut « inconnu » (`namesAnotherDaemon`, `state-file.ts:134-143` ; `buildWasReplaced`, `build-watch.ts:54-66`).

### 6.7 Différé : recyclage d'un worker partagé bloqué (ex-6g)

Un appel `search` ou `host` qui dépasse sa borne rend la main et libère sa voie, mais continue dans le worker partagé, qui n'est pas recréé (`pool.ts:698-728`, DÉDUIT). Un worker réellement bloqué le reste jusqu'à l'arrêt du daemon, où il est terminé après la borne de fermeture (`pool.ts:740-755`), et il empêche entre-temps le départ sur inactivité (§6.3).

Le recyclage n'est pas fait : le besoin n'est pas mesuré, et ce worker porte l'état de toutes les sessions (viewer, Log Hub). À rouvrir sur les compteurs du sous-lot 6f (`search_worker` et `host_worker`, `timeouts` et `overdue`, §6.5), ou sur une occurrence réelle.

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
| Workers du pool court (`AIDEX_DAEMON_WORKERS`) | plancher 2, plafond 4 par défaut, réglable de 2 à 16 ; plafond dépassé seulement par le remplacement du plancher pendant l'arrêt d'un worker, un fil par worker en arrêt, 30 s au plus, §5.3 |
| Appel d'outil des voies `read` et `write` | 60 s (SUPPOSÉ), §5.3 |
| Appel de voie `long` | `screenshot` 200 s plus son `delay` (60 s au plus), `windows` 60 s (SUPPOSÉ) ; `scan`, `init`, `global_init` sans borne, §5.3 |
| Appel des voies `search` et `host` | 150 s, 30 s (SUPPOSÉ) ; à l'échéance l'appel rend une erreur et libère sa voie, le worker partagé continue, §5.3 |
| Voie d'écriture tenue pour une tâche de fond | 30 s au plus après le résultat (`router.ts:234-247`) |
| Démarrage d'un worker | 30 s (SUPPOSÉ) ; dépassé au démarrage du daemon : code 1, §6.1 |
| Chargement d'un modèle, requête d'embedding | 600 s, 120 s (SUPPOSÉ), §5.4 |
| Inactivité avant départ | 600 s (`AIDEX_DAEMON_IDLE_SEC`, 0 pour jamais), constatée chaque seconde, §6.3 |
| Relecture du fichier d'état (daemon en trop) | 2 s après `listen`, puis toutes les 30 s, §6.1 |
| Comparaison au build sur disque | à chaque `HELLO` et création de worker, et toutes les 30 s, §6.4 |
| Réponse `CONTROL` attendue par le CLI | connexion 2 s, réponse 5 s (`control.ts:38-39`) |
| Tolérance sur l'heure de création d'un processus à terminer | 2 s (`control.ts:41`) |
| Fichier tenu par un autre processus | réessais pendant environ 0,9 s, §6.6 |
| Attente à la fermeture | 10 s pour les sessions, puis 10 s pour les workers (SUPPOSÉ), 1 s pour les réponses `CONTROL` ; `init` et `global_init` sans borne, §6.3 |

## 8. Mémoire attendue

Toutes les lignes de ce tableau viennent du même instrument (`Get-Process`, WS et privé, Node 22.11, Windows), mesures du lot 4 (RAPPORTÉ, Kleos #70323) sauf mention.

| État du daemon, sans modèle | WS | Privé | Étiquette |
|---|---|---|---|
| Fil principal seul, sans pool | 89 Mo | 106 Mo | MESURÉ par le lot 4 |
| Avec 1 worker | environ 130 Mo | environ 150 Mo | estimation du lot 4 ; état que le daemon livré n'atteint pas (plancher de 2) |
| **Vrai daemon, 2 workers, l'état de repos** | **174 Mo** | **202 Mo** | MESURÉ par le sous-lot 4b sur le daemon réel, fils vivants prouvés par ping et par des appels servis (RAPPORTÉ, commit `86c4d5e`) ; remplace l'estimation « environ 165 / 195 » |
| **Vrai daemon, 4 workers** | **242 Mo** | **288 Mo** | MESURÉ, même source ; remplace l'estimation « environ 250 / 290 » |
| Un worker de plus, entre 2 et 4 | 34 Mo | 43 Mo | DÉDUIT des deux lignes précédentes : (242 - 174) / 2 et (288 - 202) / 2 |
| Banc à 4 workers, au repos | 186 Mo | 230 Mo | MESURÉ ; base du banc 44 Mo WS, donc non additionnable aux lignes ci-dessus |
| Banc à 4 workers, après 1600 appels | 197 à 216 Mo | 231 à 250 Mo | MESURÉ ; pic 252 et 305 |
| Banc, workers terminés | 54 Mo | | MESURÉ |

À ajouter selon l'usage :

- un worker de modèle `jina-code` : 331 à 367 Mo WS pour un processus nu plus ce worker (MESURÉ, `613186f9`) ; jusqu'à 1436 Mo WS après un lot, rendus à sa terminaison (§5.4) ;
- un worker éphémère par tâche longue en cours, de l'ordre d'un worker du pool (SUPPOSÉ) ;
- un relais Rust par session : non mesuré.

**Seuil de rentabilité.** Un serveur direct coûte environ 106 Mo privés (MESURÉ, `36a1d0a2`, même instrument). Le daemon au repos avec 2 workers coûte 202 Mo privés (MESURÉ, tableau ci-dessus), plus les relais : 212 Mo pour deux serveurs directs contre 202 Mo, donc égalité à 2 sessions à 10 Mo près, gain à partir de 3 (DÉDUIT, hors coût des relais et hors modèle). La mesure ne déplace pas le seuil que l'estimation donnait.

Lecture du coût par worker : les deux premiers coûtent ensemble 85 Mo WS et 96 Mo privés au-dessus du fil principal seul (174 - 89 et 202 - 106), soit plus par tête que les suivants (34 et 43 Mo). Cette différence est DÉDUITE de deux mesures de lots différents (lot 4 pour le fil seul, sous-lot 4b pour le daemon réel) : même instrument, mais pas le même processus, donc à ne pas lire comme un coût exact du premier worker. Le mode daemon ne rapporte donc rien à un utilisateur qui n'ouvre qu'une session, ce qui confirme qu'il doit rester optionnel (§12, Q3).

Mesure finale, même instrument avant et après : carte `50a8be3a`.

## 9. Mesures à faire avant le code

| Mesure | Carte | Ce qu'un résultat contraire change |
|---|---|---|
| Un enfant lancé par `spawn` après `listen` hérite-t-il du socket d'écoute sous Node 22 et Windows ? | `749334ac` | indexation en lot dans un worker éphémère |
| Le SDK MCP accepte plusieurs `Server` et un transport sur mesure | `749334ac` | réponse à `initialize` écrite à la main |
| `process.exit()` dans un worker n'arrête que le worker | `749334ac` | garde autour des handlers |
| Durée de démarrage du daemon jusqu'à la publication | FAIT (lot 6d) : 0,56 à 0,84 s | sans objet, §6.2 |
| Écart entre `started_at_ms` et l'heure de création lue par le relais, sur 20 lancements | `f161cce3` | tolérance de 2 s |
| RSS d'un relais au repos | `f161cce3` | bilan mémoire |
| Le code `cfg(unix)` du relais compile et passe ses tests (aucune cible Linux sur le poste, RAPPORTÉ) | `f161cce3` | le relais n'est livré que pour Windows |
| `realpathSync.native` et `canonicalize` rendent la même chaîne sur une jonction, un lecteur réseau, un nom 8.3 | `f161cce3` | règle d'écriture du chemin du §4.1 |
| Un daemon lancé depuis une tuile Kory survit à sa fermeture | `f161cce3` | lancement hors job |
| Mémoire du processus après la fin d'un worker de modèle gonflé | FAIT (lot 3) : WS 1436 vers 50 Mo | sans objet, §5.4 |
| Coût d'un worker du pool qui charge vec0 et ouvre `global.db` | FAIT (lot 3) : environ 1 Mo | sans objet, §5.4 |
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

## 11 bis. Arbitrages de réalisation du relais (2026-12-02)

Quatre points laissés ouverts par la spec, tranchés après lecture de `relay/PROTOCOL-NOTES.md` et du code du relais. Les précisions normatives de ces notes sont reportées aux §4.1, §4.4, §4.6, §6.1 et §6.2 ; en cas d'écart, la spec fait foi.

| Point | Décision | Raison | Où |
|---|---|---|---|
| A. Daemon muet et fenêtre de 10 s | Au démarrage : repli à 10 s, aucun arrêt de PID. Les 30 s ne valent qu'aux reconnexions. | Arrêter un daemon coupe toutes les sessions ; 10 s ne prouvent pas un blocage. Résidu couvert par `aidex daemon stop`. | §4.1, §6.2, §6.3 |
| B. `code_root` du `HELLO` | Chemin canonique du dossier `build`, la chaîne hachée pour `<racine8>`. | Une seule règle d'écriture pour les deux usages ; la racine du dépôt n'existe pas pour une installation npm. | §4.1, §4.4 |
| C. Point d'entrée et Node | `--entry` sinon déduction ; `--node`, `AIDEX_NODE`, puis `node` du PATH, inchangé. `aidex setup` écrit toujours les deux ; le daemon vérifie ses addons avant de se publier et sort avec le code 3 sinon. | Garder l'usage sans configuration, et rendre l'échec immédiat et lisible là où le PATH est faux. | §6.1 |
| D. Écriture échouée | Remise en file seulement si aucun octet de la trame n'est parti ; sinon appel traité comme en vol. Trois conditions normatives. | Vrai côté daemon : une trame n'est exécutée que reçue entière. Après une écriture partielle, l'état du socket n'est pas sûr. | §4.6 |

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

## 13. Tests : coût et règle de banc

Le temps des tests du daemon vient surtout d'attentes sur de vraies bornes de production, dont une partie dans des `beforeAll` que les durées par test de jest ne montrent pas. Rendre ces bornes injectables est la carte `6caf0059`, différée par l'opérateur ; les mesures et le détail par borne y sont.

Règle de banc de mutants, fixée par le team-lead et l'opérateur (carte `749334ac`) :

1. chaque mutant tourne d'abord avec `-t` sur le `describe` censé le tuer ; les fichiers entiers ne servent qu'aux survivants ;
2. jusqu'à quatre mutants en parallèle, chacun avec sa copie de build et son dossier temporaire ;
3. tout mutant tué par un test borné en temps, ou par une assertion de durée, est rejoué seul avant d'être compté ;
4. à chaque correction le banc est ciblé ; le banc complet n'est passé qu'une fois, en fin de lot, avant le push.

Un `npm run build` pendant un run de tests du daemon dans le même checkout fait sortir les daemons de ce run (§6.4) : construire d'abord, tester ensuite. `--runInBand` et `--maxWorkers=1` restent interdits (`.claude/CLAUDE.md`).
