# Déploiement très simple sur Vercel

1. Dézipper ce dossier.
2. Mettre tous les fichiers dans un dépôt GitHub privé.
3. Dans Vercel : Add New Project → choisir le dépôt → Deploy.
4. Dans Vercel : Project → Settings → Environment Variables.
5. Ajouter :
   - ANTHROPIC_API_KEY = ta clé API Anthropic
   - ANTHROPIC_MODEL = claude-sonnet-4-6
   - ANTHROPIC_VERSION = 2023-06-01
6. Dans Vercel : Deployments → ... → Redeploy.

Si le build échoue : ouvrir les Build Logs et copier la première ligne rouge au-dessus de “Command npm run build exited with 1”.
