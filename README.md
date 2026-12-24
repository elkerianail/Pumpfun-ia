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
| Peu de vendeurs | Beaucoup d'acheteurs, très peu de vendeurs depuis 15 minutes |
| Élan | Le token qui monte le plus vite, et qui monte encore |
| Repli | Une forte baisse sur une heure, puis un prix qui repart |
| Foule | Le token qui attire le plus d'acheteurs différents |
| Hasard | Un token au hasard : un agent qui ne fait pas mieux que lui ne sait rien |

Tous achètent dans le même groupe de tokens : diplômés de pump.fun depuis moins de 3 jours, au moins 1 000 $ échangés en 15 minutes, et toujours dans la réserve officielle créée par pump.fun.
Tous vendent de la même façon : +100 %, −35 %, ou au bout de 6 heures. Mise : 5 % du portefeuille.

Coûts comptés : 1,25 % de frais et 1 % de glissement à l'achat comme à la vente (3 % sur un stop), 0,0003 SOL de priorité par transaction, achat une minute après la décision.

Les règles sont figées le 24 décembre 2026, avant le premier trade. Les changer remet les compteurs à zéro.

## L'arrêter

Onglet **Actions** → **Robot** → menu **…** → **Disable workflow**.

## Sources des prix

Données de [GeckoTerminal](https://www.geckoterminal.com) et de [DexScreener](https://dexscreener.com), publiques et gratuites.

Ceci n'est pas un conseil financier. Un résultat fictif ne garantit rien avec de l'argent réel.
