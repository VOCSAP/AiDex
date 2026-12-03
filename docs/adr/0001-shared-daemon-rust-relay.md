# ADR 0001 : un daemon AiDex partagé, joint par un relais Rust par session

Date : 2026-12-02. Statut : ACCEPTÉ par l'opérateur le 2026-12-02 (révision 2, après challenge indépendant). Carte : `54c7be93`.
Conception détaillée : `docs/superpowers/specs/2026-12-02-aidex-daemon-design.md`.

## Contexte

Un serveur MCP AiDex tourne par session Claude Code, jusqu'à 23 sur un poste. Chacun coûte 77 à 116 Mo privés sans modèle d'embeddings, 395 à 429 Mo avec (MESURÉ, carte `36a1d0a2`).

Le protocole n'a pas d'état de session : chaque outil reçoit son chemin de projet et ouvre puis ferme sa base (`src/commands/shared.ts:74-86`). Le processus, lui, en a un : répertoire courant, environnement, caches de module. Ces trois états étaient par session parce qu'un processus servait une session. Un daemon les rend communs et permanents.

## Décisions de principe (opérateur, 2026-12-02)

1. Un daemon propre à AiDex, dans ce dépôt, utilisable par tout utilisateur.
2. Un relais natif Rust par session.
3. Aucune session n'attend une autre : tout appel d'outil passe par un pool de workers.
4. Le viewer reste en processus CLI.
5. Les modèles d'embeddings vivent une fois, dans un worker dédié.

`worker_threads` est retenu contre des processus enfants (MESURÉ, carte `fee5dabb`).

## Décisions de réalisation

| Sujet | Décision | Écarté |
|---|---|---|
| Instance unique | Objectif au mieux. Un second daemon reste correct (SQLite arbitre) mais dégradé (pas de file d'écriture commune, mémoire doublée) ; il se retire seul. | Le port comme verrou. |
| Découverte | Port attribué par l'OS, publié dans `~/.aidex/daemon/<racine8>.json`. Un daemon retire son fichier au début de toute sortie, et seulement s'il est encore le sien. | Dix ports candidats ; port fixe ; pipe nommé. |
| Identité du daemon | Jeton `instance` authentifié dans la poignée de main ; heure de démarrage comparée avec une tolérance de 2 s avant d'arrêter un PID. | Heure de création exacte : Node n'a pas l'API. |
| Authentification | HMAC-SHA256 mutuel. Clé créée par le relais avec une DACL protégée ; sous Windows le relais est le seul gardien de la DACL, Node n'ayant pas d'API d'ACL. | Loopback sans preuve ; audit de la DACL par le daemon. |
| Scellement | Absent en version 1, ajoutable par négociation de version. | AES-256-GCM dès le départ. |
| Log Hub | `127.0.0.1` et `/blob` confiné, par la carte `32fa4620`, prérequis. | Daemon livré avec un port sans authentification. |
| Connexions | Une connexion persistante par session ; un `Server` MCP par connexion. | Une connexion par requête. |
| Reconnexion | Le relais rejoue `initialize`. Un appel en vol n'est jamais rejoué ; un appel non transmis attend 15 s au plus. | Erreur immédiate ; rejeu des appels en vol. |
| Chemins relatifs | Rendus absolus par le routeur contre le `cwd` de la session. | Résolution contre le cwd du daemon. |
| Environnement | `AIDEX_TOOLS_DISABLE` par session ; le reste global au daemon. | Transmission par appel. |
| Caches de module | Un verdict par cache : cache de requête globale désactivé, `fileSizeCache` borné à un appel, `_upgradeAttempted` remis à faux sur échec. | Diffusion des invalidations entre isolats. |
| Routage | Cinq voies : `read`, `write`, `long`, `search`, `host`. Table totale, vérifiée par test. | Affinité projet vers worker. |
| Écritures | Une à la fois par projet, voie tenue jusqu'à la fin des tâches de fond ; `aidex_query` ne réindexe pas quand la voie est occupée ; délai SQLite de 250 ms et 1 s dans le daemon. | Le `busy_timeout` de 5 s seul. |
| Pool | 2 à 4 workers courts : un appel qui trouve tous les workers occupés attend en file, et un worker de plus n'est créé qu'au-delà de 300 ms d'attente. Plancher de 2, réversible à 1 sur mesure du compteur d'attentes. Un worker éphémère par tâche longue. | Pool fixe ; création dès que tous les workers sont occupés ; plancher de 1. |
| Embeddings | Un worker par modèle derrière un `Embedder` distant posé sur `createEmbedder` ; recherche dans un worker sans modèle ; lot d'indexation en processus enfant. | Table de modèles dans un worker unique. |
| Éviction | Par inactivité, en terminant le worker (MESURÉ, carte `613186f9`). | Plafond mémoire fixe ; `dispose()` seul. |
| Repli | Serveur direct au démarrage de la session seulement. | Repli en cours de session. |
| Arrêt | 600 s sans session ; fermeture propre des modèles et de `global.db`. | Daemon sans arrêt. |
| Mise à jour | `build/.build-id` comparé au disque, jamais à un relais ; retrait ordonné sans couper d'appel en vol ni attendre `init`. | Comparaison au `HELLO` ; coexistence de deux daemons jusqu'à la fermeture des sessions. |

## Force décisive

L'absence d'état de session dans le protocole rend un second daemon correct et une bascule de session sans perte. Elle ne rend pas le daemon gratuit : chaque état de processus doit recevoir un traitement écrit, et un appel en vol garde une issue inconnue.

## Conséquences

- Positives : coût mémoire fixe plus un relais par session ; un modèle résident par identifiant ; un appel long ne gèle que son worker.
- Négatives : un crash du daemon coupe toutes les sessions le temps d'une relance ; un binaire Rust à construire ; une clé et des fichiers d'état à exploiter ; une écriture sur un projet attend la fin de l'embedding de la précédente.
- Limite connue : les clés LLM lues dans l'environnement sont celles de la session qui a lancé le daemon ; `~/.aidex/llm.json` fait foi.
- Hors `src/daemon/` : `applyToolFilter` prend sa valeur en paramètre ; `query()` reçoit un drapeau interne ; les quatre sites qui lancent un embedding sans l'attendre (`update`, `remove`, `note`, `task`) enregistrent leur tâche de fond ; ouverture de base à délai réglable ; deux correctifs de cache ; le script de build écrit un identifiant.

## Non vérifié

Aucun test n'a été exécuté pour cet ADR. Dix mesures restent à faire avant le code (§9 de la conception). Un challenge indépendant a été rendu ; ses seize points et leur verdict sont au §11 de la conception.

## Arbitrages de l'opérateur (2026-12-02)

1. Pas de scellement des trames en version 1.
2. Un daemon périmé se retire seul, de façon ordonnée.
3. Le relais est construit en local par `cargo` ; le mode daemon est optionnel.
4. Arrêt après 600 s sans session.
5. `~/.aidex/llm.json` fait foi pour les clés LLM en mode daemon.
6. Le défaut du Log Hub est corrigé dans le fork (carte `32fa4620`), sans signalement upstream.

Options écartées : §12 de la conception. Aucune question ouverte.
