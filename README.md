# Pumpfun-ia

Un simulateur de trading de tokens pump.fun. **Argent fictif uniquement** : aucun portefeuille, aucune clé, aucun achat réel.

- **L'app** : https://elkerianail.github.io/Pumpfun-ia/ (code sur la branche `gh-pages`)
- **Le robot** : il tourne sur GitHub, sans téléphone ni ordinateur allumé (code dans `robot/`, résultats sur la branche `donnees`)

## Ce que fait le robot

Toutes les 30 minutes environ :

1. il relève les tokens pump.fun les plus échangés du moment ;
2. cinq agents, avec 1 SOL fictif chacun, achètent au plus un token chacun ;
3. il suit chaque trade minute par minute et note le résultat, frais et retard compris ;
4. il garde la courbe de chaque token, même de ceux qu'il n'a pas achetés, pour comparer et apprendre.

| Agent | Ce qu'il achète |
| --- | --- |
| Sans vendeurs | Depuis 15 minutes, au moins 40 acheteurs et au plus 0,15 vendeur par acheteur, sans compter les échanges de moins de 10 $ |
| Élan | Le token qui monte le plus vite, et qui monte encore |
| Repli | Une forte baisse sur une heure, puis un prix qui repart |
| Foule | Le token qui attire le plus d'acheteurs différents |
| Hasard | Un token au hasard : un agent qui ne fait pas mieux que lui ne sait rien |

Tous achètent dans le même groupe de tokens : diplômés de pump.fun depuis moins de 3 jours, au moins 1 000 $ échangés en 15 minutes, et toujours dans la réserve officielle créée par pump.fun.
Tous vendent de la même façon : +100 %, −35 %, ou au bout de 6 heures. Mise : 5 % du portefeuille.

Coûts comptés : 1,25 % de frais et 1 % de glissement à l'achat comme à la vente, 0,0003 SOL de priorité par transaction, achat une minute après la décision. Un stop est vendu au **plus bas prix de sa minute** : beaucoup de ces tokens perdent 90 % en une seule vente, et aucun robot ne sort avant.

Les règles sont figées le 24 décembre 2026, avant le premier trade compté. Les changer remet les compteurs à zéro.

**Aucune règle connue ne gagne pour l'instant.** Sur 1 962 tokens diplômés de juin 2026, avec des ventes au stop réalistes, « Sans vendeurs »
perdait environ 10 % par trade, et acheter tous les tokens environ 21 %. C'est donc la règle qui perd le moins, pas une règle qui gagne. Le
seuil de 10 $ écarte les robots qui font des milliers de micro-échanges pour gonfler l'activité.

**Correction du 25 décembre 2026.** Jusque-là, un stop était compté pile à −35 %, ce qui embellissait tous les résultats : « Sans vendeurs »
semblait gagner 5,6 % par trade en juin. Les trades de la première nuit ont été recalculés un par un avec leur vraie courbe.

## Stop fixe ou stop suiveur ?

Chaque achat est vendu de deux façons, pour comparer. Le portefeuille des agents suit la première.

- **Stop fixe** : +100 %, −35 %, ou 6 heures.
- **Stop suiveur** : +50 %, 20 % sous le plus haut prix atteint, ou 6 heures.

Sur les 112 tokens de la première nuit, le stop suiveur perdait 13,7 % par trade en moyenne, contre 27,3 % pour le stop fixe. Il ne règle pas les
effondrements : la moitié arrivent alors que le prix est à moins de 20 % de son sommet, et sur 34 effondrements observés à la seconde près, 22 ont duré 2 secondes ou moins.

## Ce que disent les données, au 28 décembre 2026

436 tokens suivis depuis le 24 décembre, coûts et chutes compris :

- Acheter chaque token une fois perd 21,1 % par trade (± 6,3) avec le stop fixe, et 15,8 % (± 3,7) avec le stop suiveur.
- Un token sur deux perd au moins 60 % en une seule minute dans les 6 heures.
- Ces effondrements se prévoient bien : ils touchent surtout les tokens sans vendeurs, proches de leur sommet, ou gonflés par des
  micro-échanges. Sur des tokens jamais vus, les 40 % les plus sûrs s'effondrent 16 fois sur 100, les 20 % les plus risqués 93 fois.
- Les éviter ne suffit pas : les tokens les plus sûrs perdent autant, plus lentement. Aucun modèle n'a trouvé de groupe gagnant.
- « Sans vendeurs » est la seule règle à l'équilibre : 0,0 % par trade (± 25,7) sur 30 trades. Trop peu pour conclure.

## S'il passe trop rarement

GitHub lance les tâches planifiées quand il a de la place : souvent 10 à 30 minutes de retard, parfois plus sur un compte récent.
Un relais est prévu : chaque passage programme le suivant, sans occuper de machine en attendant. Il démarre dès qu'une minuterie existe :
**Settings** → **Environments** → **New environment** → nom `attente` → cocher **Wait timer**, 25 minutes → **Save protection rules**.

## L'arrêter

Onglet **Actions** → **Robot** → menu **…** → **Disable workflow**.

## Sources des prix

Données de [GeckoTerminal](https://www.geckoterminal.com) et de [DexScreener](https://dexscreener.com), publiques et gratuites.
Tokens de juin : [ian05012/solana-memecoin-dataset](https://github.com/ian05012/solana-memecoin-dataset).

Ceci n'est pas un conseil financier. Un résultat fictif ne garantit rien avec de l'argent réel.
