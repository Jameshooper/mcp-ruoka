# Recipe photos and pictures plan

Spec: `docs/superpowers/specs/2026-12-22-recipe-photos-design.md`

1. `src/photos/` (`scanner.py` from Kela helper, `tool.py`, locked requirements) and `src/photo-tool.ts`, which runs it
   one photo at a time with limits on time and memory and without the app's secrets.
2. `src/pictures.ts` (files by content hash) and `picture` on a recipe: kept on re-save, removed with the recipe.
3. `src/draft-book.ts`: cleaned view beside the original, `setDraftPhotoView`, `cutDishPhoto`, a draft's own picture.
4. `src/web-recipe.ts` and `src/instagram.ts`: the picture's address, and a checked, size-limited download.
5. Tools: `save_recipe` takes `dishPhoto`; `get_recipe_draft_photo` can show the cut first.
6. Backup: `pictures/<hash>.jpg`, each checked against its name.
7. Page: inbox controls, thumbnails, picture on the recipe, add/change/remove.
8. Dockerfiles, CI, README, version 0.47.0.
