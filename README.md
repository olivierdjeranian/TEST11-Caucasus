# Caucasus Philosophicus — version cloud corrigée

Cette version corrige le code initial pour un usage réel hors de Claude Artifact :

- stockage local robuste via `localStorage`, sans dépendre de `window.storage` ;
- route serveur `/api/claude` pour appeler Anthropic sans exposer la clé API dans le navigateur ;
- compatibilité Vercel et Netlify ;
- interface d'ingestion PDF/images, file d'attente, base, synthèses, questions-réponses, import/export TXT.

## Déploiement Vercel

1. Crée un dépôt GitHub avec ces fichiers.
2. Va dans Vercel, puis **Add New Project**.
3. Importe le dépôt.
4. Ajoute ces variables d'environnement :
   - `ANTHROPIC_API_KEY` : ta clé API Anthropic.
   - `ANTHROPIC_MODEL` : `claude-sonnet-4-6` par défaut.
   - `ANTHROPIC_VERSION` : `2023-06-01`.
5. Déploie.
6. Ouvre l'URL générée.

## Déploiement Netlify

1. Crée un dépôt GitHub avec ces fichiers.
2. Va dans Netlify, puis **Add new site**.
3. Build command : `npm run build`.
4. Publish directory : `dist`.
5. Ajoute les mêmes variables d'environnement.
6. Déploie.

Le fichier `netlify.toml` redirige `/api/claude` vers la fonction Netlify.

## Usage comme Claude Artifact

Tu peux aussi copier le contenu de `src/App.jsx` dans Claude et demander :

> Recrée cet artifact React interactif à partir du code suivant. Corrige seulement ce qui empêche l'affichage.

Dans ce mode, l'interface s'affichera, mais les appels automatiques à Claude ne fonctionneront que si un endpoint `/api/claude` existe quelque part. Le mode vraiment autonome est donc le déploiement Vercel/Netlify.

## Limites importantes

- Ne mets jamais ta clé API dans `App.jsx` ni dans le navigateur.
- Les PDF volumineux peuvent échouer selon les limites du fournisseur cloud. Compresse les gros fichiers si nécessaire.
- La base est stockée dans le navigateur de l'utilisateur. Pour une base partagée multi-appareils, il faudrait ajouter Supabase/Firebase/Postgres.
