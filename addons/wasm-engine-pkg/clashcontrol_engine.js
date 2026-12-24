/* @ts-self-types="./clashcontrol_engine.d.ts" */

/**
 * Registry of meshes whose triangle data and BVH are built ONCE and reused
 * across many pair queries. Every query goes through exactly the same
 * internals as the stateless `mesh_intersect_raw` / `mesh_min_distance`
 * (`intersect_raw_prebuilt` / `min_distance_prebuilt`), and `BvhNode::build`
 * is a pure function of the triangle data, so results are bit-identical to
 * the free functions (and therefore to the JS reference).
 */
export class Engine {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        EngineFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_engine_free(ptr, 0);
    }
    /**
     * The registered mesh's BVH, flattened (layout above).
     * @param {number} id
     * @returns {Float64Array | undefined}
     */
    bvh_flat(id) {
        try {
            const retptr = wasm.__wbindgen_add_to_stack_pointer(-16);
            wasm.engine_bvh_flat(retptr, this.__wbg_ptr, id);
            var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
            var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
            let v1;
            if (r0 !== 0) {
                v1 = getArrayF64FromWasm0(r0, r1).slice();
                wasm.__wbindgen_export2(r0, r1 * 8, 8);
            }
            return v1;
        } finally {
            wasm.__wbindgen_add_to_stack_pointer(16);
        }
    }
    /**
     * Drop every registered mesh.
     */
    clear() {
        wasm.engine_clear(this.__wbg_ptr);
    }
    /**
     * @param {number} id
     * @returns {boolean}
     */
    has(id) {
        const ret = wasm.engine_has(this.__wbg_ptr, id);
        return ret !== 0;
    }
    /**
     * Same return value as `mesh_intersect_raw(tris(id_a), tris(id_b))`:
     * the raw point list with `max_depth` appended, or an empty Vec on a
     * miss / empty mesh. `None` (JS `undefined`) when either id is not
     * registered, so a caller bug can never masquerade as "no clash".
     * @param {number} id_a
     * @param {number} id_b
     * @returns {Float64Array | undefined}
     */
    intersect(id_a, id_b) {
        try {
            const retptr = wasm.__wbindgen_add_to_stack_pointer(-16);
            wasm.engine_intersect(retptr, this.__wbg_ptr, id_a, id_b);
            var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
            var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
            let v1;
            if (r0 !== 0) {
                v1 = getArrayF64FromWasm0(r0, r1).slice();
                wasm.__wbindgen_export2(r0, r1 * 8, 8);
            }
            return v1;
        } finally {
            wasm.__wbindgen_add_to_stack_pointer(16);
        }
    }
    /**
     * @returns {boolean}
     */
    is_empty() {
        const ret = wasm.engine_is_empty(this.__wbg_ptr);
        return ret !== 0;
    }
    /**
     * Number of registered meshes.
     * @returns {number}
     */
    len() {
        const ret = wasm.engine_len(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * Same return value as `mesh_min_distance(tris(id_a), tris(id_b))`
     * (`[distance, ax,ay,az, bx,by,bz]`, or `[Infinity]` for an empty
     * mesh). `None` when either id is not registered.
     * @param {number} id_a
     * @param {number} id_b
     * @returns {Float64Array | undefined}
     */
    min_distance(id_a, id_b) {
        try {
            const retptr = wasm.__wbindgen_add_to_stack_pointer(-16);
            wasm.engine_min_distance(retptr, this.__wbg_ptr, id_a, id_b);
            var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
            var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
            let v1;
            if (r0 !== 0) {
                v1 = getArrayF64FromWasm0(r0, r1).slice();
                wasm.__wbindgen_export2(r0, r1 * 8, 8);
            }
            return v1;
        } finally {
            wasm.__wbindgen_add_to_stack_pointer(16);
        }
    }
    /**
     * Same return value as `mesh_min_distance_within(tris(id_a), tris(id_b),
     * seed_sq)`. `None` when either id is not registered.
     * @param {number} id_a
     * @param {number} id_b
     * @param {number} seed_sq
     * @returns {Float64Array | undefined}
     */
    min_distance_within(id_a, id_b, seed_sq) {
        try {
            const retptr = wasm.__wbindgen_add_to_stack_pointer(-16);
            wasm.engine_min_distance_within(retptr, this.__wbg_ptr, id_a, id_b, seed_sq);
            var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
            var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
            let v1;
            if (r0 !== 0) {
                v1 = getArrayF64FromWasm0(r0, r1).slice();
                wasm.__wbindgen_export2(r0, r1 * 8, 8);
            }
            return v1;
        } finally {
            wasm.__wbindgen_add_to_stack_pointer(16);
        }
    }
    /**
     * Hit, clearance and refinement of one pair in one call: the JS worker's
     * 17-float record (`refine::narrow`). `None` when an id is unknown.
     * @param {number} id_a
     * @param {number} id_b
     * @param {number} flags
     * @param {number} seed_sq
     * @returns {Float64Array | undefined}
     */
    narrow(id_a, id_b, flags, seed_sq) {
        try {
            const retptr = wasm.__wbindgen_add_to_stack_pointer(-16);
            wasm.engine_narrow(retptr, this.__wbg_ptr, id_a, id_b, flags, seed_sq);
            var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
            var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
            let v1;
            if (r0 !== 0) {
                v1 = getArrayF64FromWasm0(r0, r1).slice();
                wasm.__wbindgen_export2(r0, r1 * 8, 8);
            }
            return v1;
        } finally {
            wasm.__wbindgen_add_to_stack_pointer(16);
        }
    }
    constructor() {
        const ret = wasm.engine_new();
        this.__wbg_ptr = ret;
        EngineFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    /**
     * Register (or replace) mesh `id`: copies `tris` (9 floats/triangle) and
     * builds its BVH with the same code the free functions use.
     * @param {number} id
     * @param {Float32Array} tris
     */
    register(id, tris) {
        const ptr0 = passArrayF32ToWasm0(tris, wasm.__wbindgen_export);
        const len0 = WASM_VECTOR_LEN;
        wasm.engine_register(this.__wbg_ptr, id, ptr0, len0);
    }
    /**
     * The element's boxes, `[engine-frame min xyz, max xyz, world min xyz,
     * max xyz]`, needed by `narrow`. Returns whether `id` is registered.
     * @param {number} id
     * @param {Float64Array} boxes
     * @returns {boolean}
     */
    set_boxes(id, boxes) {
        const ptr0 = passArrayF64ToWasm0(boxes, wasm.__wbindgen_export);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.engine_set_boxes(this.__wbg_ptr, id, ptr0, len0);
        return ret !== 0;
    }
    /**
     * Total registered triangle floats (for the JS side's memory budget).
     * @returns {number}
     */
    total_floats() {
        const ret = wasm.engine_total_floats(this.__wbg_ptr);
        return ret;
    }
    /**
     * Drop mesh `id`. Returns whether it was registered.
     * @param {number} id
     * @returns {boolean}
     */
    unregister(id) {
        const ret = wasm.engine_unregister(this.__wbg_ptr, id);
        return ret !== 0;
    }
}
if (Symbol.dispose) Engine.prototype[Symbol.dispose] = Engine.prototype.free;

/**
 * Batch intersection test: test one mesh against many.
 * Legacy/back-compat entry point (pre-averaged centroids, no AABB filter).
 * Prefer `batch_intersect_raw` for parity with the JS reference.
 *
 * `tris_a` is the reference mesh. `all_tris` is a flat array of ALL triangle
 * data for multiple meshes. `offsets` is [start0, end0, start1, end1, ...]
 * indexing into all_tris (in floats, not triangles). Each pair (start, end)
 * defines one mesh.
 *
 * Returns a flat array of results: [meshIdx, cx, cy, cz, depth, ...]
 * Only includes meshes that intersect.
 * @param {Float32Array} tris_a
 * @param {Float32Array} all_tris
 * @param {Uint32Array} offsets
 * @param {number} _epsilon
 * @returns {Float32Array}
 */
export function batch_intersect(tris_a, all_tris, offsets, _epsilon) {
    try {
        const retptr = wasm.__wbindgen_add_to_stack_pointer(-16);
        const ptr0 = passArrayF32ToWasm0(tris_a, wasm.__wbindgen_export);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passArrayF32ToWasm0(all_tris, wasm.__wbindgen_export);
        const len1 = WASM_VECTOR_LEN;
        const ptr2 = passArray32ToWasm0(offsets, wasm.__wbindgen_export);
        const len2 = WASM_VECTOR_LEN;
        wasm.batch_intersect(retptr, ptr0, len0, ptr1, len1, ptr2, len2, _epsilon);
        var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
        var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
        var v4 = getArrayF32FromWasm0(r0, r1).slice();
        wasm.__wbindgen_export2(r0, r1 * 4, 4);
        return v4;
    } finally {
        wasm.__wbindgen_add_to_stack_pointer(16);
    }
}

/**
 * Batch intersection, raw-point variant for parity with `_runBatch`'s JS
 * path: same BVH traversal/cap as `mesh_intersect_raw`, but for every mesh
 * in `offsets` (even ones with zero hits, so the caller can populate a
 * pair-result cache with confirmed misses, not just hits).
 *
 * Returns a flat f64 array of records, one per valid mesh (invalid offset
 * ranges are skipped, matching `mesh_intersect_raw`'s empty-input miss):
 *   [meshIdx, maxDepth, nPtsFloats, x0,y0,z0, x1,y1,z1, ...]
 * repeated per mesh. `nPtsFloats` is 0 for a confirmed BVH-level miss.
 * @param {Float32Array} tris_a
 * @param {Float32Array} all_tris
 * @param {Uint32Array} offsets
 * @returns {Float64Array}
 */
export function batch_intersect_raw(tris_a, all_tris, offsets) {
    try {
        const retptr = wasm.__wbindgen_add_to_stack_pointer(-16);
        const ptr0 = passArrayF32ToWasm0(tris_a, wasm.__wbindgen_export);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passArrayF32ToWasm0(all_tris, wasm.__wbindgen_export);
        const len1 = WASM_VECTOR_LEN;
        const ptr2 = passArray32ToWasm0(offsets, wasm.__wbindgen_export);
        const len2 = WASM_VECTOR_LEN;
        wasm.batch_intersect_raw(retptr, ptr0, len0, ptr1, len1, ptr2, len2);
        var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
        var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
        var v4 = getArrayF64FromWasm0(r0, r1).slice();
        wasm.__wbindgen_export2(r0, r1 * 8, 8);
        return v4;
    } finally {
        wasm.__wbindgen_add_to_stack_pointer(16);
    }
}

/**
 * Test if two triangle meshes intersect (hard clash detection).
 * Legacy/back-compat entry point — pre-averaged centroid, no AABB filter.
 * Prefer `mesh_intersect_raw` for parity with the JS reference.
 * @param {Float32Array} tris_a
 * @param {Float32Array} tris_b
 * @param {number} _epsilon
 * @returns {Float32Array}
 */
export function mesh_intersect(tris_a, tris_b, _epsilon) {
    try {
        const retptr = wasm.__wbindgen_add_to_stack_pointer(-16);
        const ptr0 = passArrayF32ToWasm0(tris_a, wasm.__wbindgen_export);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passArrayF32ToWasm0(tris_b, wasm.__wbindgen_export);
        const len1 = WASM_VECTOR_LEN;
        wasm.mesh_intersect(retptr, ptr0, len0, ptr1, len1, _epsilon);
        var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
        var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
        var v3 = getArrayF32FromWasm0(r0, r1).slice();
        wasm.__wbindgen_export2(r0, r1 * 4, 4);
        return v3;
    } finally {
        wasm.__wbindgen_add_to_stack_pointer(16);
    }
}

/**
 * Test if two triangle meshes intersect, mirroring the JS reference's
 * `_bvhTraverseAll` collection pass EXACTLY (max 8 points, i.e. `pts.length
 * < 24` floats). Returns the RAW point list with `max_depth` appended as
 * the last element, or an empty Vec if there is no BVH-level hit at all.
 * index.html must run the same `_pointInBothBoxes` filter + averaging over
 * this that it runs over the JS-collected points (see
 * `_postProcessIntersectPoints` in index.html).
 * @param {Float32Array} tris_a
 * @param {Float32Array} tris_b
 * @returns {Float64Array}
 */
export function mesh_intersect_raw(tris_a, tris_b) {
    try {
        const retptr = wasm.__wbindgen_add_to_stack_pointer(-16);
        const ptr0 = passArrayF32ToWasm0(tris_a, wasm.__wbindgen_export);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passArrayF32ToWasm0(tris_b, wasm.__wbindgen_export);
        const len1 = WASM_VECTOR_LEN;
        wasm.mesh_intersect_raw(retptr, ptr0, len0, ptr1, len1);
        var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
        var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
        var v3 = getArrayF64FromWasm0(r0, r1).slice();
        wasm.__wbindgen_export2(r0, r1 * 8, 8);
        return v3;
    } finally {
        wasm.__wbindgen_add_to_stack_pointer(16);
    }
}

/**
 * Compute the true minimum mesh-to-mesh distance between two triangle
 * meshes: point-to-triangle (both directions) + edge-edge, BVH-
 * accelerated. Bit-identical port of `_meshMinDist`'s JS fallback (see
 * `mesh_dist.rs` and index.html's `_bvhMinDistTraverse`/`_triTriDistSq`
 * doc comments) — same BVH shape as `mesh_intersect_raw` (bvh::BvhNode),
 * same sub-test order, same "first strictly smaller wins" tie-break.
 *
 * Replaces the old vertex-to-vertex spatial-hash walk (`spatial_hash.rs`,
 * removed), which measured only how close two meshes' VERTICES were — a
 * point resting mid-face on the other mesh (no nearby vertex) reported
 * Infinity/far instead of its real (small) distance. See CLAUDE.md task
 * notes for the verified repro (a small device 0.1m above a 10x10m slab
 * center).
 *
 * `tris_a` and `tris_b` are flat Float32Arrays, 9 floats per triangle
 * (matching `mesh_intersect_raw`'s wire shape) — NOT raw vertices.
 *
 * Returns [distance, ax, ay, az, bx, by, bz] always — `distance` is
 * `Infinity` (single-element `[Infinity]`, no pair) only when either input
 * is empty; with two non-empty meshes a finite distance and closest-point
 * pair is always found (unlike the old grid walk, there is no "search
 * neighborhood" that can come up empty).
 * @param {Float32Array} tris_a
 * @param {Float32Array} tris_b
 * @returns {Float64Array}
 */
export function mesh_min_distance(tris_a, tris_b) {
    try {
        const retptr = wasm.__wbindgen_add_to_stack_pointer(-16);
        const ptr0 = passArrayF32ToWasm0(tris_a, wasm.__wbindgen_export);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passArrayF32ToWasm0(tris_b, wasm.__wbindgen_export);
        const len1 = WASM_VECTOR_LEN;
        wasm.mesh_min_distance(retptr, ptr0, len0, ptr1, len1);
        var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
        var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
        var v3 = getArrayF64FromWasm0(r0, r1).slice();
        wasm.__wbindgen_export2(r0, r1 * 8, 8);
        return v3;
    } finally {
        wasm.__wbindgen_add_to_stack_pointer(16);
    }
}

/**
 * `mesh_min_distance` restricted to surfaces closer than `sqrt(seed_sq)`:
 * `[distance, ax,ay,az, bx,by,bz]` (bit-identical to `mesh_min_distance`)
 * when the minimum is below the seed, else `[Infinity]` (also for an empty
 * mesh).
 * @param {Float32Array} tris_a
 * @param {Float32Array} tris_b
 * @param {number} seed_sq
 * @returns {Float64Array}
 */
export function mesh_min_distance_within(tris_a, tris_b, seed_sq) {
    try {
        const retptr = wasm.__wbindgen_add_to_stack_pointer(-16);
        const ptr0 = passArrayF32ToWasm0(tris_a, wasm.__wbindgen_export);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passArrayF32ToWasm0(tris_b, wasm.__wbindgen_export);
        const len1 = WASM_VECTOR_LEN;
        wasm.mesh_min_distance_within(retptr, ptr0, len0, ptr1, len1, seed_sq);
        var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
        var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
        var v3 = getArrayF64FromWasm0(r0, r1).slice();
        wasm.__wbindgen_export2(r0, r1 * 8, 8);
        return v3;
    } finally {
        wasm.__wbindgen_add_to_stack_pointer(16);
    }
}

/**
 * @param {Float64Array} box_min
 * @param {Float64Array} box_max
 * @param {Uint32Array} model_idx
 * @param {Uint8Array} in_a
 * @param {Uint8Array} in_b
 * @param {Uint8Array} same_model_allowed
 * @param {number} margin
 * @returns {Uint32Array}
 */
export function sweep_and_prune(box_min, box_max, model_idx, in_a, in_b, same_model_allowed, margin) {
    try {
        const retptr = wasm.__wbindgen_add_to_stack_pointer(-16);
        const ptr0 = passArrayF64ToWasm0(box_min, wasm.__wbindgen_export);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passArrayF64ToWasm0(box_max, wasm.__wbindgen_export);
        const len1 = WASM_VECTOR_LEN;
        const ptr2 = passArray32ToWasm0(model_idx, wasm.__wbindgen_export);
        const len2 = WASM_VECTOR_LEN;
        const ptr3 = passArray8ToWasm0(in_a, wasm.__wbindgen_export);
        const len3 = WASM_VECTOR_LEN;
        const ptr4 = passArray8ToWasm0(in_b, wasm.__wbindgen_export);
        const len4 = WASM_VECTOR_LEN;
        const ptr5 = passArray8ToWasm0(same_model_allowed, wasm.__wbindgen_export);
        const len5 = WASM_VECTOR_LEN;
        wasm.sweep_and_prune(retptr, ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3, ptr4, len4, ptr5, len5, margin);
        var r0 = getDataViewMemory0().getInt32(retptr + 4 * 0, true);
        var r1 = getDataViewMemory0().getInt32(retptr + 4 * 1, true);
        var v7 = getArrayU32FromWasm0(r0, r1).slice();
        wasm.__wbindgen_export2(r0, r1 * 4, 4);
        return v7;
    } finally {
        wasm.__wbindgen_add_to_stack_pointer(16);
    }
}
function __wbg_get_imports() {
    const import0 = {
        __proto__: null,
        __wbg___wbindgen_throw_41e9ee4f547fc59a: function(arg0, arg1) {
            throw new Error(getStringFromWasm0(arg0, arg1));
        },
    };
    return {
        __proto__: null,
        "./clashcontrol_engine_bg.js": import0,
    };
}

const EngineFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_engine_free(ptr, 1));

function getArrayF32FromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return getFloat32ArrayMemory0().subarray(ptr / 4, ptr / 4 + len);
}

function getArrayF64FromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return getFloat64ArrayMemory0().subarray(ptr / 8, ptr / 8 + len);
}

function getArrayU32FromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return getUint32ArrayMemory0().subarray(ptr / 4, ptr / 4 + len);
}

let cachedDataViewMemory0 = null;
function getDataViewMemory0() {
    if (cachedDataViewMemory0 === null || cachedDataViewMemory0.buffer.detached === true || (cachedDataViewMemory0.buffer.detached === undefined && cachedDataViewMemory0.buffer !== wasm.memory.buffer)) {
        cachedDataViewMemory0 = new DataView(wasm.memory.buffer);
    }
    return cachedDataViewMemory0;
}

let cachedFloat32ArrayMemory0 = null;
function getFloat32ArrayMemory0() {
    if (cachedFloat32ArrayMemory0 === null || cachedFloat32ArrayMemory0.byteLength === 0) {
        cachedFloat32ArrayMemory0 = new Float32Array(wasm.memory.buffer);
    }
    return cachedFloat32ArrayMemory0;
}

let cachedFloat64ArrayMemory0 = null;
function getFloat64ArrayMemory0() {
    if (cachedFloat64ArrayMemory0 === null || cachedFloat64ArrayMemory0.byteLength === 0) {
        cachedFloat64ArrayMemory0 = new Float64Array(wasm.memory.buffer);
    }
    return cachedFloat64ArrayMemory0;
}

function getStringFromWasm0(ptr, len) {
    return decodeText(ptr >>> 0, len);
}

let cachedUint32ArrayMemory0 = null;
function getUint32ArrayMemory0() {
    if (cachedUint32ArrayMemory0 === null || cachedUint32ArrayMemory0.byteLength === 0) {
        cachedUint32ArrayMemory0 = new Uint32Array(wasm.memory.buffer);
    }
    return cachedUint32ArrayMemory0;
}

let cachedUint8ArrayMemory0 = null;
function getUint8ArrayMemory0() {
    if (cachedUint8ArrayMemory0 === null || cachedUint8ArrayMemory0.byteLength === 0) {
        cachedUint8ArrayMemory0 = new Uint8Array(wasm.memory.buffer);
    }
    return cachedUint8ArrayMemory0;
}

function passArray32ToWasm0(arg, malloc) {
    const ptr = malloc(arg.length * 4, 4) >>> 0;
    getUint32ArrayMemory0().set(arg, ptr / 4);
    WASM_VECTOR_LEN = arg.length;
    return ptr;
}

function passArray8ToWasm0(arg, malloc) {
    const ptr = malloc(arg.length * 1, 1) >>> 0;
    getUint8ArrayMemory0().set(arg, ptr / 1);
    WASM_VECTOR_LEN = arg.length;
    return ptr;
}

function passArrayF32ToWasm0(arg, malloc) {
    const ptr = malloc(arg.length * 4, 4) >>> 0;
    getFloat32ArrayMemory0().set(arg, ptr / 4);
    WASM_VECTOR_LEN = arg.length;
    return ptr;
}

function passArrayF64ToWasm0(arg, malloc) {
    const ptr = malloc(arg.length * 8, 8) >>> 0;
    getFloat64ArrayMemory0().set(arg, ptr / 8);
    WASM_VECTOR_LEN = arg.length;
    return ptr;
}

let cachedTextDecoder = new TextDecoder('utf-8', { ignoreBOM: true, fatal: true });
cachedTextDecoder.decode();
const MAX_SAFARI_DECODE_BYTES = 2146435072;
let numBytesDecoded = 0;
function decodeText(ptr, len) {
    numBytesDecoded += len;
    if (numBytesDecoded >= MAX_SAFARI_DECODE_BYTES) {
        cachedTextDecoder = new TextDecoder('utf-8', { ignoreBOM: true, fatal: true });
        cachedTextDecoder.decode();
        numBytesDecoded = len;
    }
    return cachedTextDecoder.decode(getUint8ArrayMemory0().subarray(ptr, ptr + len));
}

let WASM_VECTOR_LEN = 0;

let wasmModule, wasmInstance, wasm;
function __wbg_finalize_init(instance, module) {
    wasmInstance = instance;
    wasm = instance.exports;
    wasmModule = module;
    cachedDataViewMemory0 = null;
    cachedFloat32ArrayMemory0 = null;
    cachedFloat64ArrayMemory0 = null;
    cachedUint32ArrayMemory0 = null;
    cachedUint8ArrayMemory0 = null;
    return wasm;
}

async function __wbg_load(module, imports) {
    if (typeof Response === 'function' && module instanceof Response) {
        if (!module.ok) {
            throw new Error(`failed to fetch Wasm: ${module.status} ${module.statusText} fetching '${module.url}'`);
        }

        if (typeof WebAssembly.instantiateStreaming === 'function') {
            try {
                return await WebAssembly.instantiateStreaming(module, imports);
            } catch (e) {
                const validResponse = expectedResponseType(module.type);

                if (validResponse && module.headers.get('Content-Type') !== 'application/wasm') {
                    console.warn("`WebAssembly.instantiateStreaming` failed because your server does not serve Wasm with `application/wasm` MIME type. Falling back to `WebAssembly.instantiate` which is slower. Original error:\n", e);

                } else { throw e; }
            }
        }

        const bytes = await module.arrayBuffer();
        return await WebAssembly.instantiate(bytes, imports);
    } else {
        const instance = await WebAssembly.instantiate(module, imports);

        if (instance instanceof WebAssembly.Instance) {
            return { instance, module };
        } else {
            return instance;
        }
    }

    function expectedResponseType(type) {
        switch (type) {
            case 'basic': case 'cors': case 'default': return true;
        }
        return false;
    }
}

function initSync(module) {
    if (wasm !== undefined) return wasm;


    if (module !== undefined) {
        if (Object.getPrototypeOf(module) === Object.prototype) {
            ({module} = module)
        } else {
            console.warn('using deprecated parameters for `initSync()`; pass a single object instead')
        }
    }

    const imports = __wbg_get_imports();
    if (!(module instanceof WebAssembly.Module)) {
        module = new WebAssembly.Module(module);
    }
    const instance = new WebAssembly.Instance(module, imports);
    return __wbg_finalize_init(instance, module);
}

async function __wbg_init(module_or_path) {
    if (wasm !== undefined) return wasm;


    if (module_or_path !== undefined) {
        if (Object.getPrototypeOf(module_or_path) === Object.prototype) {
            ({module_or_path} = module_or_path)
        } else {
            console.warn('using deprecated parameters for the initialization function; pass a single object instead')
        }
    }

    if (module_or_path === undefined) {
        module_or_path = new URL('clashcontrol_engine_bg.wasm', import.meta.url);
    }
    const imports = __wbg_get_imports();

    if (typeof module_or_path === 'string' || (typeof Request === 'function' && module_or_path instanceof Request) || (typeof URL === 'function' && module_or_path instanceof URL)) {
        module_or_path = fetch(module_or_path);
    }

    const { instance, module } = await __wbg_load(await module_or_path, imports);

    return __wbg_finalize_init(instance, module);
}

export { initSync, __wbg_init as default };
