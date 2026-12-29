# The 12-area map

The planner's data covers New York. This adds Washington, DC, Maryland, Delaware, Pennsylvania, New Jersey,
Connecticut, Rhode Island, Massachusetts, Vermont, New Hampshire and Maine, as a second data folder next to it. The
New York folder is only read.

```bash
scenic setup                                    # New York first, if it is not built yet
scenic region build                             # writes data/northeast
SCENIC_DATA=data/northeast scenic serve --runtime
```

`region build` runs five steps; name some with `--steps` to run only those, and limit `split` and `score` to some
states with `--only VT CT`. Each state's log is `states/<CODE>/build.log`. Finished downloads and up-to-date scoring
stages are skipped.

| Step | What it does |
|---|---|
| `fetch` | The other states' OSM extracts, elevation tiles and Census state lines. New York's downloads are linked, not copied. |
| `graph` | One road network from all extracts, and each road's state. |
| `split` | Per state: its roads plus a 5 km strip of its neighbours' roads. |
| `score` | The scoring stages of New York's build, one state at a time (`--jobs` at once). |
| `merge` | One score table, one list of stops, one place index, and `region.json`. |

## Scores compare across states

A road's S is a rank: 0.8 means it beats 80 % of the road miles in the data. Ranking all states together would move
every New York score, and ranking each state by itself would make 0.8 mean something else in Delaware than in Vermont.
So New York's ranking is the ruler for all of them:

- New York's roads keep the S, travel time and stops they have in the New York folder.
- Every other state is scored in its own run, which gives each road a raw score (`smooth`). S is then read off New
  York's raw-to-S curve. S = 0.8 anywhere means "as scenic as the New York road that beats 80 % of New York's road
  miles". A road duller or more scenic than any in New York gets New York's lowest or highest S.

The page's "scenier than p % of New York road miles" and its colour classes stay true for the same reason. The curve
is kept in `region.json` (`ny_scale`).

## Roads and loops cross state lines

The network is built from all extracts at once, not joined afterwards, so a road over a line is one road, and a drive
or a drive-around loop can use it like any other. Three things need care there:

- **Extracts overlap.** Each holds whole ways that cross its edge. Each way is kept once. New York's extract is older
  than the others: a road wholly in New York comes from New York's extract only, and one wholly in another state from
  that state's.
- **Scores near a line** need the water, hills and junctions on the other side. Each state's run includes the 5 km
  strip and reads the extracts of the states within 15 km.
- **Stops near a line** are found from both sides. A stop belongs to the state its road is in, and where two states
  found the same place (within the detector's own spacing) one is dropped; New York's stays.

All extracts but New York's must be from the same day, or roads near a line may not meet. `fetch` therefore keeps an
extract it already has. To update them, delete them all from `raw/` first.
