# Discipline de mesure : recits dates et chiffres

Les regles tiennent dans `.claude/CLAUDE.md`, section "Discipline de mesure". Ce fichier garde les recits et mesures complets.

**Mesurer avant de prescrire, y compris ses propres intuitions.** Sur la session
d'etude du 2026-08-12, quatre hypotheses portees par le team-lead ont ete detruites par
la mesure, sur quatre. Invalider sa propre recommandation est le resultat attendu, pas
un echec.

**Etiqueter chaque affirmation MESURE / DEDUIT / SUPPOSE.** Une affirmation MESURE
s'accompagne de sa commande et de la ligne de sortie decisive. Une affirmation nue se
renvoie a qui tient le contexte plutot que de se verifier soi-meme.

**Verifier qu'un corpus de mesure EXISTE avant de s'y fier.** Les corpus de reference
ont deja ete supprimes sans que la doctrine soit mise a jour. Etat courant du poste :
`.claude/CLAUDE.local.md`.

**Piege d'echantillonnage mesure le 2026-08-13, a ne pas reproduire.** Echantillonner un
ensemble de termes au niveau OCCURRENCE au lieu du TERME DISTINCT sur-represente les
mots frequents et fabrique une conclusion fausse. Un echantillon par occurrence rendait
0 sur 45 des litteraux rejetes deja atteignables par la dimension `symbol` ; le batch
complet au niveau terme distinct a rendu 61 pourcent NON atteignables. Sur toute mesure
de couverture d'index : echantillonner au niveau du terme distinct, et rendre SEPAREMENT
le poids en occurrences. Jamais un seul des deux chiffres.

**Ne jamais publier un RATIO sans avoir verifie que ses deux nombres viennent du meme
chemin.** Deux nombres qui portent le meme nom ne mesurent pas forcement la meme
grandeur. Ce depot a paye TROIS FOIS pour cette exacte erreur : la section 14 de
`LOCAL-PATCHES.md` raconte un facteur 10 inexplique, ne comparant en fait qu'un agregat
sur 20 repetitions a un appel unique, qui a motive un revert complet ; et le 2026-08-13,
des facteurs de croissance de 1,4 a 8,7 ont ete publies puis stockes en memoire longue
pour une reindexation qui n'avait fait bouger les index que de quelques pourcents.
Puis le 2026-09-02 : la preuve que differer un outil MCP ne le rend pas gratuit
invoquait "deux chemins independants" qui etaient en fait deux vues du MEME compteur
`/context`, son agregat et son detail par outil. Refaite contre `usage` de l'API, la
conclusion tient, mais la preuve initiale ne prouvait rien (section outils, plus bas).
Le piege exact : `init()` rend dans `itemsFound` une somme de PAIRES TERME-FICHIER,
tandis qu'`aidex_status` et `aidex_scan` rendent un compte de TERMES GLOBALEMENT
DISTINCTS (`src/db/database.ts:242`). Le rapport entre les deux vaut le nombre moyen de
fichiers par terme, donc il VARIE par projet : des facteurs qui melangent les deux
sources ne sont comparables ni a la realite, ni entre eux. Carte `740c6f5d` FERMEE : la
sortie d'indexation nomme desormais la premiere grandeur `Term-file pairs (raw case)`,
donc les deux chiffres ne sont plus confondables a la lecture. Les deux grandeurs
existent toujours et restent non comparables : la vigilance porte maintenant sur tout
NOUVEAU compteur rendu a un humain ou a un agent.

Trois reflexes qui en decoulent, par ordre d'efficacite :
1. Quand un ecart depasse un facteur 2 sans cause evidente, **suspecter l'unite avant de
   suspecter les donnees**. L'hypothese de depart etait une perte de 76 pourcent de
   l'index ; il n'y avait aucune perte.
2. **Preferer une question a reponse BINAIRE a un compte** quand la question s'y prete.
   Savoir si un index detient des litteraux multi-mots se tranche par un `aidex_query`
   en `kinds: ["literal"]`, en un appel. Aucun compte, quelle que soit son unite, ne
   repond a cette question.
3. **Une explication qui reproduit la valeur exacte ne se discute pas.** Le diagnostic a
   ete accepte parce qu'il rendait 55250 au chiffre pres, pas parce qu'il etait
   plausible.

**Une deduction qui reposait sur un chiffre faux devient INCONNUE, pas FAUSSE.** La
retenir comme refutee serait une seconde erreur, symetrique de la premiere. Retirer une
conclusion sans la remplacer est une fin legitime.

**Calibrer un defaut sur des requetes REELLEMENT emises**, jamais sur des exemples
ecrits a la main. La source de trace disponible est decrite dans
`.claude/CLAUDE.local.md`.
