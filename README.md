# Pumpfun desk

Simulateur de trading de tokens pump.fun, **en argent fictif**. Deux façons de jouer, toutes deux sur le vrai marché :

- **Le robot** tourne sur GitHub, jour et nuit, sans téléphone allumé ni clé. Cinq agents y font la course sur les
  tokens « diplômés » de pump.fun. Son code et sa notice sont sur la branche `main`, ses résultats sur `donnees`.
- **La mesure de l'appareil** lit chaque nouveau token en direct sur Solana, avec une clé Helius et la page ouverte.

Elle n'a ni portefeuille, ni clé privée, ni moyen d'envoyer une transaction. Rien ne prouve que ses règles
gagnent de l'argent : elle sert justement à le mesurer.

## S'en servir

1. Ouvrir la page, https://elkerianail.github.io/Pumpfun-ia/. Elle s'ouvre sur le robot : rien à régler.
2. Pour la mesure de l'appareil, onglet « Direct », « Vrai marché » : coller la clé Helius, ou l'adresse RPC complète, puis « Enregistrer et tester ».
3. « Lancer la preuve » : 10 vrais tokens sont relus en entier et chaque trade est comparé aux soldes de la blockchain.
4. « Démarrer la mesure ». La page doit rester ouverte : écran verrouillé, la mesure se met en pause.
5. « Labo », « Préparer le fichier pour Claude » : un classeur Excel avec le rapport, les trades et les tokens
   enregistrés, pour chercher de meilleures règles hors de l'app. Le fichier ne contient jamais la clé.

La clé et les résultats restent dans le navigateur de l'appareil. Ne jamais mettre la clé dans ce dépôt, il est public.

## Comment les trades sont lus sans vider le forfait Helius

Le 23 décembre 2026, 10 vrais tokens ont donné 1 059 transactions pour 17 trades : le reste vient de robots qui
citent la courbe sans rien acheter. Tout relire coûterait une centaine de crédits par token. La page fait donc ainsi :

- En direct, les trades sont lus dans les journaux (« logs ») de chaque transaction, sans crédit de lecture.
- Avant toute décision, ils doivent s'enchaîner, réserve après réserve, de la création du token à l'état réel de sa
  courbe sur la blockchain. Si c'est le cas, rien ne manque.
- Sinon, le trade manquant est cherché par dichotomie, grâce au solde en SOL de la courbe. S'il reste un trou, le
  token est « illisible » et n'est jamais acheté.
- Le forfait gratuit donne environ 33 000 crédits par jour. Chaque heure de mesure en prend un tiers de ce qui reste :
  l'app va vite au début, puis laisse de côté une partie des nouveaux tokens, tirés au hasard.
- Avec les crédits en trop, le labo enregistre aussi des tokens refusés (créateur trop gros, achats groupés, Mayhem),
  jamais achetés, pour savoir si ces filtres sont bien réglés.

## Ce qu'il y a dedans

| Dossier | Rôle |
| --- | --- |
| `index.html` | La page prête à servir, construite à partir de `src/`. Ne pas la modifier à la main. |
| `src/pump` | Lecture des trades pump.fun : logs, transactions, contrôle qu'aucun trade ne manque |
| `src/core` | Portefeuille fictif, score, labo, statistiques, marché de démonstration |
| `src/core/robot.ts`, `src/ui/robot.ts` | L'écran du robot : lit `etat.json` sur la branche `donnees`, et les prix du moment chez DexScreener et GeckoTerminal |
| `src/ui` | Interface |
| `tests` | Cœur, lecture des trades, moteur, gestes, et l'app entière contre un faux fournisseur Solana |

## Modifier

```
npm install
npm run construire        # refait index.html
npm run types
npm test                  # 5 minutes
npm run test:navigateur   # 10 minutes, avec Chrome
```

Les règles d'achat et de vente sont dans `src/core/rules.ts`. Elles ne changent pas pendant une mesure.
