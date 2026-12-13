// Tile backends: storages behind the one TileService, and combinators over them.
export * as Backend from "./Backend.ts"
export * as Compose from "./Compose.ts"
export * as FlatGeobuf from "./FlatGeobuf.ts"
export * as PMTiles from "./PMTiles.ts"
export * as TileCache from "./TileCache.ts"
export * as Xyz from "./Xyz.ts"
// COGP (Cloud-Optimized GeoParquet) is a separate entry, "@stagemap/tiles/cogp": it brings a Parquet reader.
