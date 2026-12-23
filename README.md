# Pumpfun desk

Simulateur de trading de tokens pump.fun, **en argent fictif**. La page lit les vrais trades sur Solana et
fait comme si elle achetait et vendait, avec 1 SOL fictif, des frais, un délai et des échecs réalistes.

Elle n'a ni portefeuille, ni clé privée, ni moyen d'envoyer une transaction. Rien ne prouve que ses règles
gagnent de l'argent : elle sert justement à le mesurer.

## S'en servir

1. Ouvrir la page, https://elkerianail.github.io/Pumpfun-ia/. Elle démarre sur une démonstration inventée.
2. « Vrai marché » : coller la clé Helius, ou l'adresse RPC complète, puis « Enregistrer et tester ».
3. « Lancer la preuve » : 10 vrais tokens sont relus en entier et chaque trade est comparé aux soldes de la blockchain.
4. « Démarrer la mesure ». La page doit rester ouverte : écran verrouillé, la mesure se met en pause.

La clé et les résultats restent dans le navigateur de l'appareil. Ne jamais mettre la clé dans ce dépôt, il est public.

## Ce qu'il y a dedans

| Dossier | Rôle |
| --- | --- |
| `index.html` | La page prête à servir, construite à partir de `src/`. Ne pas la modifier à la main. |
| `src/pump` | Lecture des trades pump.fun : logs, transactions, contrôle qu'aucun trade ne manque |
| `src/core` | Portefeuille fictif, score, labo, statistiques, marché de démonstration |
| `src/ui` | Interface |
| `tests` | Cœur, moteur, gestes, et l'app entière contre un faux fournisseur Solana |

## Modifier

```
npm install
npm run construire        # refait index.html
npm run types
npm test                  # 2 minutes
npm run test:navigateur   # 9 minutes, avec Chrome
```

Les règles d'achat et de vente sont dans `src/core/rules.ts`. Elles ne changent pas pendant une mesure.
