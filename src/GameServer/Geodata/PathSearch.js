'use strict';

// Each coordinate occupies 16 bits, including the floor on multi-level maps.
// Outside the map (or with a fractional height from a missing region) keep
// the original exact key. Bitwise operations would truncate the high bits.
function cellKey(x, y, z) {
    if (x >= -32768 && x < 32768 && y >= -32768 && y < 32768 &&
        z >= -32768 && z < 32768 && Number.isInteger(z)) return (z * 65536 + y) * 65536 + x;
    return `${x},${y},${z}`;
}

// A node's index is also its insertion order. Parents are immutable even
// when a better path to the same cell is pushed later.
class PathSearch {
    constructor() {
        this.count = this.length = 0;
        this.grow(256);
    }

    grow(size) {
        for (const field of ['x', 'y', 'parent', 'heap', 'g', 'z', 'h', 'f']) {
            const array = field === 'z' || field === 'h' || field === 'f'
                ? new Float64Array(size) : new Int32Array(size);
            if (this[field]) array.set(this[field]);
            this[field] = array;
        }
    }

    compare(a, b) {
        return this.f[a] - this.f[b] || this.h[a] - this.h[b] || a - b;
    }

    push(x, y, z, g, h, weight, parent) {
        const node = this.count++;
        if (node === this.heap.length) this.grow(node * 2);
        this.x[node] = x;
        this.y[node] = y;
        this.z[node] = z;
        this.g[node] = g;
        this.h[node] = h;
        this.f[node] = g + weight * h;
        this.parent[node] = parent;
        const heap = this.heap;
        let i = this.length++;
        while (i > 0) {
            const up = (i - 1) >> 1;
            if (this.compare(heap[up], node) <= 0) break;
            heap[i] = heap[up];
            i = up;
        }
        heap[i] = node;
    }

    pop() {
        const heap = this.heap;
        const first = heap[0];
        const last = heap[--this.length];
        let i = 0;
        while (i * 2 + 1 < this.length) {
            const left = i * 2 + 1, right = left + 1;
            const child = right < this.length && this.compare(heap[right], heap[left]) < 0 ? right : left;
            if (this.compare(heap[child], last) >= 0) break;
            heap[i] = heap[child];
            i = child;
        }
        heap[i] = last;
        return first;
    }
}

// One idle buffer per thread, at most 2.75 MiB. A suspended generator owns
// its buffer until completion or cancellation, even if another search starts.
let idle;
function acquire() {
    const search = idle || new PathSearch();
    idle = null;
    return search;
}

function release(search) {
    search.count = search.length = 0;
    if (search.heap.length <= 65536) idle = search;
}

module.exports = { cellKey, acquire, release };
