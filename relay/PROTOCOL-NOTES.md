# Précisions de protocole du relais (version 1)

Ce fichier complète `docs/superpowers/specs/2026-12-02-aidex-daemon-design.md` (§4, §6) sur les points que la spec laisse ouverts. Il est écrit par le relais ; le daemon Node doit s'y conformer. Les vecteurs de test exécutables sont dans `relay/tests/vectors/auth-v1.json` (générés par un script Python indépendant du code Rust, relus par `relay/tests/vectors.rs`).

## Encodages

| Objet | Encodage |
|---|---|
| Clé `~/.aidex/daemon.key` | 64 caractères hexadécimaux (32 octets), espaces de fin tolérés. Créée par le relais seul. |
| `daemon_nonce`, `relay_nonce` | 32 octets aléatoires, base64url sans padding, dans les charges JSON. Le relais refuse un `daemon_nonce` qui ne décode pas à 32 octets. |
| `instance` | Chaîne opaque. Le relais la compare en égalité de chaîne au champ `instance` du fichier d'état ; elle n'a pas de format imposé (la spec : 32 octets aléatoires, base64url recommandé). |
| MAC | base64url sans padding de 32 octets. |
| Charges | JSON UTF-8. Les MAC et les hash portent sur les octets bruts de la charge tels que reçus, jamais sur une re-sérialisation. |

## Clé

- Seul le relais crée `~/.aidex/daemon.key` : fichier temporaire privé (descripteur de sécurité protégé dès `CreateFileW` sous Windows, mode 0600 sous Unix) puis lien dur vers le nom final, qui échoue si la cible existe ; le perdant d'une course relit la clé du gagnant.
- Le relais relit la clé sur disque à chaque ouverture de session, audit des droits compris, puis seulement quand l'heure de modification du fichier change.
- Une clé trouvée ouverte (DACL non protégée ou accordant des droits à un autre compte sous Windows, mode non 0600 sous Unix) ou dont le propriétaire n'est pas l'utilisateur courant n'est jamais conservée ni réparée : elle est remplacée par une nouvelle clé. Resserrer les droits ne révoquerait pas un descripteur déjà ouvert par un autre compte. Le daemon en place refuse alors le nouveau MAC, le relais lance un daemon neuf, et l'ancien se retire seul comme daemon en trop.
- Plusieurs relais qui trouvent la même clé compromise : un seul prend le verrou `~/.aidex/daemon.key.regen` (création exclusive), relit le fichier sous le verrou (un rival a pu le remplacer), l'efface et publie la nouvelle clé par lien dur ; les autres attendent la disparition du verrou (périmé après 10 s) et relisent. Une seule clé reste en circulation.
- Le descripteur de sécurité de la clé nomme le propriétaire (`O:<SID de l'utilisateur>`) : sans cela, le propriétaire serait celui par défaut du jeton, le groupe Administrateurs sous un jeton élevé, et chaque session élevée ferait remplacer la clé par la session normale et inversement. Un jeton élevé n'a pas pu être testé sur ce poste (UAC) : la preuve est le SDDL pur et le propriétaire mesuré d'une clé fraîchement créée sous le jeton normal.

## Formule des MAC

```
mac(role, parts) = base64url(HMAC-SHA256(clé, "aidex-daemon-v1|" + role + "|" + parts.join("|")))
hash(payload)    = base64url(SHA-256(octets bruts de la charge))

MAC relais  (dans AUTH)    = mac("relay",  [daemon_nonce, relay_nonce, hash(CHALLENGE), proto_min, proto_max])
MAC daemon  (dans AUTH_OK) = mac("daemon", [relay_nonce, daemon_nonce, hash(CHALLENGE), hash(AUTH), proto])
```

`proto_min`, `proto_max` et `proto` sont écrits en décimal. `proto_min`/`proto_max` du MAC relais sont ceux que le relais offre dans AUTH (1 et 1). `proto` est la version que le daemon choisit dans `AUTH_OK` ; le relais refuse une valeur hors de `1..1`.

## Découverte

- **`<racine8>`** : 8 premiers caractères hexadécimaux (minuscules) du SHA-256 des octets UTF-8 du chemin canonique du dossier qui contient `build/index.js`, c'est-à-dire le dossier `build`. Sous Windows le chemin est écrit comme `fs.realpathSync.native` : lettre de lecteur, antislash, sans préfixe `\\?\` (le relais l'ôte). Vecteur : `C:\Users\x\AiDex\build` donne `9096ec6b`. Le daemon doit calculer la même valeur, sinon le relais ne retrouve jamais son fichier d'état.
- **`code_root`** (champ de `HELLO`) : ce même chemin canonique du dossier `build`, avec la même écriture.
- Le relais lit le fichier d'état avec ces champs : `pid` (entier), `started_at_ms` (entier, millisecondes depuis 1970), `instance` (chaîne), `port` (entier). Les autres champs sont ignorés. Un fichier illisible ou incomplet vaut « fichier périmé » : course de lancement.
- Le daemon écrit le fichier par écriture atomique (fichier temporaire puis renommage), pour qu'un relais ne lise jamais un fichier partiel.
- `instance` est vérifiée sur `CHALLENGE` AVANT l'envoi de `AUTH` : une différence ferme la connexion sans qu'aucun octet d'authentification ne soit envoyé.
- Une connexion fermée ou réinitialisée AVANT tout `CHALLENGE` vaut « pas encore » : nouvel essai avec un délai de 100 ms doublé jusqu'à 5 s (gigue 0 à 25 pour cent), dans la fenêtre de démarrage ou sans limite en reconnexion. Jamais une course de lancement : un daemon coupe la 17e connexion non authentifiée, et un autre compte qui tient 16 connexions muettes ferait sinon tourner les daemons. Après 10 coupures consécutives (réglage `AIDEX_RELAY_CUT_LIMIT`), l'ouverture traite l'état comme absent et passe à la course de lancement (pid réutilisé, port repris par un serveur tiers qui ferme). Une coupure APRÈS `CHALLENGE` (MAC refusé par un daemon strict, par exemple) reste un refus qui mène à la course de lancement.
- Tentative de connexion : seulement si le fichier existe et que son `pid` est vivant, délai de 300 ms (`connect_timeout`). Mesure : sur un port loopback fermé, 321 ms avec ce délai contre 2,05 s pour `TcpStream::connect` (voir le test `closed_port_of_a_live_pid_fails_within_the_connect_delay_not_the_two_second_default`).

## Lancement et repli

- Ligne de commande du daemon : `<node> <entry> daemon run`, répertoire courant `~/.aidex`, stdin nul, stdout et stderr ajoutés à `~/.aidex/daemon/daemon.out.log`. Le daemon ne doit rien écrire d'autre sur stdout que des diagnostics.
- Environnement du daemon : celui du relais moins `AIDEX_TOOLS_DISABLE`, `NODE_OPTIONS` et toute variable `CLAUDE_CODE_*` (comparaison insensible à la casse sous Windows).
- Sous Windows, `CreateProcess` hérite de tous les handles héritables du relais : le relais retire l'héritage de ses handles stdin, stdout et stderr avant chaque lancement, sinon le daemon garderait ouverts les tubes de la première session. Le repli sur le serveur direct duplique ces handles lui-même et n'est pas touché.
- Code de sortie 3 du daemon lancé (addons natifs non chargeables, mauvais `node`) : le relais ne le relance pas, journalise la cause avec les dernières lignes de `daemon.out.log` et se replie tout de suite. Pendant une reconnexion, cette erreur est réessayée avec un délai croissant de 100 ms plafonné à 60 s, pour que `daemon.out.log` ne grossisse pas toutes les 5 s pendant toute la session (les autres erreurs fatales plafonnent à 5 s). Tout autre code de sortie relance avec ce délai jusqu'à la fin de la fenêtre.
- Verrou : `~/.aidex/daemon/<racine8>.launch`, créé exclusivement, contenu = pid du relais gagnant. Le gagnant le garde jusqu'à l'ouverture de sa session, puis le supprime. Périmé après 15 s ou si ce pid est mort ; un perdant attend 200 à 800 ms puis relit le fichier d'état.
- Le gagnant surveille le processus qu'il a lancé : s'il sort avant d'avoir publié, le relais le journalise, libère le verrou et relance après un délai de 100 ms doublé jusqu'à 5 s (gigue 0 à 25 pour cent).
- Interpréteur : `--node`, sinon `AIDEX_NODE`, sinon `node`. Point d'entrée : `--entry`, sinon `<racine>/build/index.js` déduit de l'emplacement du binaire (`<racine>/relay/target/<profil>/aidex-relay`).
- `AIDEX_DAEMON=off` : repli immédiat, le daemon n'est pas contacté.
- Fenêtre de démarrage : 10 s à partir du lancement du relais couvrent découverte, lancement, authentification et `WELCOME`. Sans `WELCOME`, le relais lance `<node> <entry>` avec son stdio d'origine ; aucun octet de stdin n'a été lu.
- **Daemon muet (30 s)** : la détection exige 30 s sans `CHALLENGE`, plus longues que la fenêtre de 10 s. Elle ne s'applique donc qu'aux ouvertures sans fenêtre, c'est-à-dire les reconnexions. Au démarrage, un daemon muet est traité comme absent de réponse : repli à 10 s, sans arrêt du PID.
- Arrêt d'un daemon muet : le pid n'est arrêté que si l'heure de création lue dans le noyau est à 2 s de `started_at_ms`. Sous POSIX l'heure vient de `ps -o etimes=` (précision d'une seconde).

## Construction et déclaration

- Construction : `cargo build --release --manifest-path relay/Cargo.toml`, binaire `relay/target/release/aidex-relay` (`.exe` sous Windows). Le faux daemon des tests n'est construit qu'avec `--features test-double`.
- Le mode relais NÉCESSITE le daemon du lot 4 ou plus (`node build/index.js daemon run` qui sert les sessions, le `cwd` de chaque session et les tâches longues sans bloquer les autres). Tant qu'il n'est pas livré, aucune déclaration MCP ne doit pointer le relais : la déclaration d'exemple relève de la carte de migration 50a8be3a.
- À la déclaration, passer l'interpréteur avec `--node` ou `AIDEX_NODE` : un `node` du PATH d'une autre ABI ne charge pas `better-sqlite3` ni `tree-sitter`, et le daemon comme le repli utilisent cet interpréteur.

## Session

- `HELLO` : `{proto, relay_version, pid, code_root, cwd, tools_disable}`. `tools_disable` est `null` quand `AIDEX_TOOLS_DISABLE` est absente, une chaîne sinon (vide comprise).
- Le relais n'envoie rien d'autre qu'`AUTH` avant d'avoir vérifié le MAC du daemon, et aucun `MCP` avant `WELCOME`. Un `ERROR` reçu avant `AUTH_OK` est ignoré comme preuve : il mène à une course de lancement. Après `HELLO`, `ERROR shutting_down` mène à une nouvelle ouverture, tout autre code est fatal pour l'ouverture.
- `WELCOME.global_env` : objet `{NOM: valeur ou null}`. Le relais écrit une ligne sur stderr pour chaque nom dont sa valeur diffère.
- Une trame `MCP` porte une ligne JSON-RPC sans saut de ligne. Les requêtes en vol sont indexées par `id` JSON-RPC (le texte JSON de l'`id`, donc `1` et `"1"` sont distincts).
- Rejeu : le relais garde la dernière requête `initialize` et la dernière `notifications/initialized`. Après chaque `WELCOME` suivant le premier, il envoie `initialize` avec l'`id` chaîne `aidex-relay-replay-<n>`, avale la réponse (une erreur est journalisée), envoie `notifications/initialized`, puis vide la file. Le daemon doit répondre à cet `initialize` comme à n'importe lequel.
- Une ligne stdin de plus de 16 777 216 octets (la limite d'une trame) reçoit tout de suite `{"error":{"code":-32600,..."exceeds the 16777216 byte limit; NOT executed"}}` si elle a un `id` ; une notification trop grande est abandonnée et journalisée. La connexion et les appels en vol ne sont pas touchés.
- Coupure : chaque requête en vol reçoit `{"error":{"code":-32603,"message":"aidex daemon connection lost; this call may or may not have been executed"}}`. Une requête n'est remise en file que si l'écriture a échoué sans qu'aucun octet n'ait été écrit et sans être une expiration (`SO_SNDTIMEO` laisse un état indéterminé sous Windows) : sinon elle reçoit la même erreur que les appels en vol, car un rejeu pourrait doubler une écriture de `note` ou `task`.
- File : 64 requêtes ou notifications au plus, 15 s au plus. Au-delà ou à l'expiration, une requête reçoit `{"error":{"code":-32603,"message":"aidex daemon unreachable: this call was NOT executed, retry"}}` ; une notification est abandonnée et journalisée.
- `PING` toutes les 15 s, `PONG` attendu en 10 s, sinon reconnexion. Écriture sur le socket : 10 s au plus.
- À la fermeture de stdin, le relais envoie `BYE {"reason":"stdin closed"}` et sort avec le code 0.

## Réglages de test

Les délais se règlent par `AIDEX_RELAY_<NOM>_MS` : `CONNECT` (300), `MUTE` (30000), `WELCOME` (10000, la fenêtre de démarrage), `PING` (15000), `PONG` (10000), `QUEUE` (15000), `WRITE` (10000, délai d'écriture sur le socket). Ils servent aux tests ; les valeurs par défaut sont celles de la spec.

## Mémoire au repos (MESURÉ)

Instrument : PowerShell `Get-Process`, champs `WorkingSet64`, `PrivateMemorySize64`, `PeakWorkingSet64`. Binaire `cargo build --release` (390 656 octets), session ouverte contre le faux daemon, trois échantillons à 8, 12 et 16 s : 5,57 Mo de working set, 1,13 Mo d'octets privés, 5,57 Mo de pic, 7 threads. Le relais de Koryphaios mesuré avec le même instrument sur le même poste : environ 6,3 Mo, 1,15 Mo, 3 threads. Windows 11, un seul poste.

## Vérification

- `cargo test --features test-double` sous `relay/` : le faux daemon et les tests d'intégration en ont besoin. `cargo build --release` ne construit que `aidex-relay`.
- `cargo check --target x86_64-unknown-linux-gnu --all-targets --features test-double` : la cible Linux est installée sur ce poste ; le code `cfg(unix)` est compilé mais jamais exécuté ici.
