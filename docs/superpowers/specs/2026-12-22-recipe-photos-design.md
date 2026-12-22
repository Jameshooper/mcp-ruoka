# Readable recipe photos, and a picture on every recipe

Approved in chat on 2026-12-22.

**Why:** a phone photo of a cookbook page is often tilted, shaded and grey, which makes it hard to read for people and
for Claude. And a recipe is easier to pick when you can see the dish.

## Readable photos

- A photo of a recipe is cleaned the way Kela helper cleans a form: find the page, straighten it, even out the light,
  make the paper white. The inbox shows the result.
- Each photo can be turned, or switched back to the original. Claude reads the version that is showing.
- The original is kept until the recipe is saved.
- If the clean-up fails, the original is used and nothing is lost.

## Pictures

- From a website: the site's own picture (schema.org `image`). From Instagram: the post's picture, when it gives one.
- From a photo: when the page shows the dish, Claude marks where, and the app cuts it from the original colours
  (whitening spoils food photos).
- Any recipe: add, change or remove the picture by hand.
- Shown in the recipe list and on the recipe, and included in backups.
- A picture that cannot be fetched never stops a recipe from being saved.

**Not included:** pictures for web recipes saved earlier (add them by hand), pictures in the Kindle books.

## Approaches

- *Own copy of Kela's cleaner, run as a small separate program* (chosen): the same results, no link between the apps.
  Costs a larger app image (Python and OpenCV).
- Calling the Kela app: no copy, but Recipes would stop working well whenever Kela is off or changed.
- Rewriting it in TypeScript: no Python, but new code to get right and different results.

Pictures are named by a hash of their contents, so a name from an imported file can never point elsewhere on the disk,
and phones can keep them for good.
