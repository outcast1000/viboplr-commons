# Changelog

## v0.4.0
- Album pages get an **About** section: the lead of the album's English Wikipedia article, credited to Wikipedia (CC BY-SA) with a link to the article. A second, free source for album pages (in Viboplr it joins the album's Review tab as another provider, after Genius). The album is found through its artist on Wikidata, so a shared title like "Greatest Hits" gets the right one; edition suffixes such as "(Remastered 2009)" or "[Super Deluxe]" are ignored. New permission: `network:en.wikipedia.org`.

## v0.3.0
- Picks photos for what is playing: offers context images (Viboplr's Now Playing Photos and cue sheets), the artist's Commons photos ranked by how close each was taken to the song's year, each saying why ("Taken in 1995, 1 year after this record"). One Wikimedia lookup per artist per hour. Viboplr versions without context images keep using the Photos gallery.

## v0.2.3
- Each AI tool now says what it is about (its category), so Viboplr's in-app assistant can offer it alongside the app's own tools of the same kind instead of sending every tool at once. Viboplr versions that don't know the field ignore it.

## v0.2.2
- Each permission now says why the plugin needs it, shown under it when Viboplr asks. No functional changes.

## v0.2.1
- Releases are now signed with the Viboplr plugin-signing key, so Viboplr allows the permissions this plugin asks for without prompting. No functional changes.

## 0.2.0

- The Photos tab's information type is now `artist_photos`, a shared name, so a future artist-photo provider joins the same Photos tab (orderable in Settings → Providers) instead of adding a second one. Photos cached under the old name are fetched again once.

## 0.1.0

- First release. Freely licensed photos from Wikimedia Commons.
- Artist pages: a Photos gallery with the artist's own Commons photos, each credited to its photographer with its licence. The credit links to the file's Commons page (Viboplr 1.0.89+).
- Finds the artist through Wikidata (exact name, music artists only) so the photos are of the right artist, not of something with the same name.
- Now Playing cue sheets: an AI assistant writing one gets this gallery as picture material (Viboplr 1.0.89+).
- `search_images` assistant tool (read-only): search Commons by artist, category or free text, with author, licence, credit line and optional thumbnails.
- Needs Viboplr 1.0.85 or newer.
