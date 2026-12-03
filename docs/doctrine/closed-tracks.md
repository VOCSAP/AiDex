# Pistes CLOSES (texte complet, chiffres et mesures)

Resume d'une ligne par piste dans `.claude/CLAUDE.md`. Ce fichier garde le texte complet.

### Pistes CLOSES, ne pas rouvrir sans fait nouveau

Chacune a ete fermee par une mesure, pas par une opinion.

1. **Elargir `LITERAL_SHAPE` a la ponctuation.** +106 items sur 4977, deux tiers de
   boilerplate SQL duplique. La condition de reouverture ecrite dans la carte (tester un
   autre langage) a ete executee sur 629 fichiers Rust : meme profil, refuse.
2. **Assouplir le SEUIL de la gate de position.** Elle ecarte 5 fois plus que
   `LITERAL_SHAPE`, mais c'est un choix de conception mesure en amont, pas un accident.
3. **Etendre `literalPosition` aux positions Rust** (carte `abf0f501`, archivee `wont`
   le 2026-08-13). 61 pourcent des 4105 termes distincts rejetes ne sont pas atteignables
   par `symbol`, mais ils ne pesent que 24,7 pourcent des occurrences, sont singleton, et
   40 sur 40 en relecture aleatoire tombent dans trois buckets deja refuses : messages de
   diagnostic et de log, descriptions et fixtures de test, lexique de sentiment. Meme
   profil mesure deux fois, sur TypeScript puis sur Rust. Reouverture uniquement si un
   langage tiers exhibe des cles de protocole ou de configuration REPETEES en position
   rejetee.
4. **Optimiser le matching `contains`.** Il pese 5 a 12 pourcent du cout d'un appel ; le
   point chaud est la jointure d'occurrences, proportionnelle au fanout.
5. **Indexer les commentaires de rationale** (carte `70e5d584`, `wont`). 0,03 a 0,21
   pourcent des lignes de commentaire, et un `grep` fait mieux en 0,1 seconde.
6. **Le cout de reindexation comme argument contre une feature.** Tranche par
   l'operateur : ponctuel, non bloquant, definitivement. Ne plus l'invoquer.
7. **Boost de recence au classement (`focus_paths` / `recent_paths`), repris du moteur
   code-context de Kleos.** Mesure le 2026-08-23 sur la trace reelle, 880 sessions et
   975 appels, proxy comportemental : le fichier ouvert juste apres une recherche revele
   la cible. Sur 429 appels `aidex_query` exploitables, 211 soit 84,4 pourcent ont deja
   la bonne cible dans le top 3 ; le boost n'aurait aide que 13 cas sur 429, soit 3,0
   pourcent, et c'est une BORNE HAUTE qui suppose zero degradation des 211 cas deja
   corrects. Fait qui tue l'argument de densite : le plafond de 100 lignes ne mord que
   dans 5,4 pourcent des appels (50 sur 933). Les trois autres pistes de la meme etude
   sont fermees ou redondantes : porter `extract.rs` serait une REGRESSION (AiDex couvre
   14 langages contre 8), et l'incrementalite par hash de contenu existe deja
   (`src/commands/init.ts`).
8. **Couche LSP / graphe de relations, volet Rust.** Le volet TypeScript etait ferme
   depuis le 2026-08-21 sur trois raisons ; le volet Rust restait ouvert. Mesure le
   2026-08-23 sur un corpus Rust de reference (depuis retire) : une seule des trois
   raisons tombe. L'homonymie EXISTE bien en Rust, contrairement a TypeScript (6,9
   pourcent des noms de methodes et 8,5 pourcent des noms de types sont ambigus, pesant
   environ 20 pourcent des sites, et pas seulement sur des impls de traits :
   `SearchResult` 7 sites, `StoreResult` 6, `LinkedMemory` 5, `get_stats` 14). Mais elle
   ne tombe PAS sur ce que l'agent cherche : sur 18 termes reellement recherches, 1 seul
   est ambigu et 12 ne sont pas des symboles definis du tout (constantes, variables
   d'environnement). Les deux autres raisons tiennent : `rust-analyzer` joue le role de
   `tsc` pour le go-to-definition, et l'agent ne reclame pas d'outil semantique
   (`aidex_search` pese 4,3 pourcent des recherches, 42 appels contre 933).
   **Condition de reouverture** : une trace d'une VRAIE session de navigation dans le
   code Rust. Les 18 termes viennent de sessions CLI et debug, corpus faible et
   probablement non representatif ; c'est la seule reserve qui empeche de fermer
   definitivement.
9. **Diff au niveau entite, inspire de `sem`** (`docs/plans/sem-entity-diff-study.md`).
   Mesure le 2026-10-04 sur la trace reelle (3360 sessions dont 796 sidechain) et sur
   les 50 derniers commits d'AiDex, koryphaios et Kleos, seuils fixes AVANT la mesure.
   Le besoin existe : `git diff/show/log` apparait dans 33,0 pourcent des sessions et
   pese 3,6 pourcent des octets rendus. Mais la solution n'y repond pas : un diff
   n'est suivi d'un `Read` du fichier que dans 5,0 pourcent des cas (seuil 30), donc
   il n'y a presque aucun `Read` a supprimer ; les changements purement cosmetiques
   pesent au plus 6,5 pourcent des entites distinctes (seuil 10), et le drapeau
   cosmetique de `sem` est faux sur 25 des 35 cas relus en TypeScript (listes
   `export { ... }`) ; la sortie par entite depasse 100 lignes sur 19,3 pourcent des
   commits (seuil 10). **Condition de reouverture** : une forme qui remplace la
   LECTURE du patch lui-meme, pas `--stat`, mesuree sur la meme trace.
10. **Resolveurs de routes de frameworks, inspire de `mex`** (`docs/plans/mex-study.md`).
   Le besoin est reel mais faible (39 routes HTTP distinctes cherchees par grep,
   91 occurrences, apres relecture : le comptage brut de 4534 motifs etait des chemins
   de fichiers). Ferme par la question binaire : `aidex_query` en
   `kinds: ["literal"]` rend deja les routes et leur handler (18 resultats pour
   `/roadmap/upsert`, 30 pour `/approval/list` sur koryphaios). Reouverture
   uniquement si une route cherchee n'est PAS rendue par la dimension `literal`.
11. **Renvoyer le corps de methode pour supprimer le `Read` qui suit une
   recherche** (carte `93b4ace0`, `wont`). Mesure le 2026-10-05 sur la trace
   (2584 sessions principales). Le besoin existe : 54 pourcent des `aidex_query`
   sont suivis d'un `Read` partiel d'un fichier rendu. Mais la moitie de ces
   `Read` visent un hit hors methode (1209 sur 2505), ou aucun corps n'aide.
   Sur les autres, au plafond optimal de 2000 octets, le gain borne haute vaut
   environ 60 tokens par session, contre 22 a 35 tokens de schema `include_body`
   payes a CHAQUE session, et il suppose que l'agent ne demande le corps que
   lorsqu'il allait lire : chaque demande inutile coute 1311 octets en moyenne,
   le gain s'annule a 662 demandes inutiles sur 3431 requetes non suivies de
   `Read`. La variante sans parametre (corps joint d'office sur un seul hit) ne
   touche que 102 requetes. **Condition de reouverture** : une mesure de la
   precision de choix de l'agent, impossible hors ligne tant que le harnais A/B
   n'est pas viable.
