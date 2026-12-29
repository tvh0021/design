/* Shortest-path trees on a CSR matrix: scipy's `dijkstra` cut down to what the search needs, on a flat 4-ary heap. */
#include <math.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

/* A heap entry is one number, so that comparing two takes no branch: the distance (the bits of doubles that are not
   negative sort like the doubles), then a count that puts the newest first among equals, as scipy mostly does, then
   the node. */
typedef unsigned __int128 Entry;
static inline Entry entry(double key, uint32_t born, int32_t node) {
    uint64_t bits;
    memcpy(&bits, &key, 8);
    return (Entry)bits << 64 | (uint64_t)~born << 32 | (uint32_t)node;
}

/* Fills `dist` and `pred` from `root` for the nodes within `limit`, or only until the `left` nodes `ends` are
   done (0: all of them). `pot`, if any, charges every arc for how much it grows along it. `pred` and `pot` may be null.
   Returns -1 without memory. */
int grow_tree(const int32_t *first, const int32_t *head, const double *cost, const double *pot, int32_t n,
              int32_t root, const int32_t *ends, int32_t left, double limit, double *dist, int32_t *pred) {
    long room = 1 << 12, size = 0;
    uint32_t born = 0;
    char *end = left ? calloc(n, 1) : NULL;
    Entry *heap = malloc(room * sizeof(Entry));
    if (!heap || (left && !end)) { free(heap); free(end); return -1; }
    for (int32_t k = left; k--; end[ends[k]] = 1) left -= end[ends[k]]; /* counts each end once */
    for (int32_t i = 0; i < n; i++) dist[i] = INFINITY;
    if (pred) for (int32_t i = 0; i < n; i++) pred[i] = -9999;
    dist[root] = 0;
    heap[size++] = entry(0, 0, root);
    while (size) {
        Entry top = heap[0], last = heap[--size];
        long i = 0;
        for (long child; (child = 4 * i + 1) < size; i = child) {
            long stop = child + 4 < size ? child + 4 : size;
            for (long j = child + 1; j < stop; j++) child = heap[j] < heap[child] ? j : child;
            if (heap[child] >= last) break;
            heap[i] = heap[child];
        }
        heap[i] = last;
        uint64_t bits = top >> 64;
        int32_t node = (int32_t)top;
        double key;
        memcpy(&key, &bits, 8);
        if (key > dist[node]) continue; /* a shorter way came later */
        if (end && end[node] && !--left) break;
        for (int32_t a = first[node]; a < first[node + 1]; a++) {
            double step = cost[a];
            if (pot) step = fmax(pot[head[a]] - pot[node] + step, 0);
            double d = key + step;
            if (d >= dist[head[a]] || d > limit) continue;
            dist[head[a]] = d;
            if (pred) pred[head[a]] = node;
            if (size == room) {
                Entry *more = realloc(heap, (room *= 2) * sizeof(Entry));
                if (!more) { free(heap); free(end); return -1; }
                heap = more;
            }
            Entry new = entry(d, ++born, head[a]);
            long j = size++;
            for (; j && new < heap[(j - 1) / 4]; j = (j - 1) / 4) heap[j] = heap[(j - 1) / 4];
            heap[j] = new;
        }
    }
    free(heap);
    free(end);
    return 0;
}
