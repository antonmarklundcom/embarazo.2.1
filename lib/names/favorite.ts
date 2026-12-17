import { db, softDelete } from "@/lib/db";

export async function toggleFavorite(name: string) {
  const database = db();
  const names = database.favoriteNames;
  await database.transaction("rw", names, async () => {
    // The unique name index still includes soft-deleted favourites.
    const existing = await names.get({ name });
    if (existing?.id === undefined) {
      await names.add({ name, createdAt: Date.now() });
    } else if (existing.deletedAt) {
      await names.update(existing.id, { deletedAt: null });
    } else {
      await softDelete("favoriteNames", existing.id);
    }
  });
}
