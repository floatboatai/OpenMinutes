/** 两个等长向量的余弦相似度；任一为零向量时返回 0。 */
export declare function cosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number;
/** 对候选逐一计算相似度，返回得分最高的 k 项（降序）。适合万级以内的本地全量比对。 */
export declare function topK<T>(query: ArrayLike<number>, rows: Iterable<{
    vector: ArrayLike<number>;
    item: T;
}>, k: number): Array<{
    item: T;
    score: number;
}>;
/** 以 Float32 小端序编码，便于存入 SQLite BLOB 列。 */
export declare function vectorToBlob(vector: ArrayLike<number>): Uint8Array;
export declare function vectorFromBlob(blob: Uint8Array): Float32Array;
