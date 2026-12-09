/**
 * Where a CPU sample is counted: the deepest frame on its stack that one of
 * these names (first match in the list wins for a frame). Names are from
 * MapLibre 6.21's unminified build, so run with STAGEMAP_MAPLIBRE_DEV=1.
 */
export const categories: ReadonlyArray<readonly [string, RegExp]> = [
  ["garbage collection", /^\(garbage collector\)/],
  ["native, not JS (program)", /^\(program\)/],
  // main thread, per frame
  ["labels: collision placement", /^(continuePlacement|placeLayerBucketPart|_placeSymbol|_placeTextBox|placeCollisionBox|placeCollisionCircles|_queryCell|_query|hitTest|_forEachCell|GridIndex|CollisionIndex|insertCollisionBox|projectAndGetPerspectiveRatio|getBucketParts|placeLayerTile|PauseablePlacement|Placement|_restorePreviousOrientation|markUsedJustification|markUsedOrientation) /],
  ["labels: opacity + vertex rewrite", /^(updateLayerOpacities|updateBucketOpacities|addOpacities|_markDuplicates|commit|packOpacity|JointOpacityState|OpacityState|updateCollisionVertices|sortFeatures|hasTextCollisionBoxData|hasIconCollisionBoxData|hasDebugData|_updatePlacement|deserializeCollisionBoxes|_deserializeCollisionBoxesForBucket|updateVariableAnchors|updateLineLabels|updateTextFitIcons) /],
  ["labels: cross-tile index", /^(addLayer|addBucket|TileLayerIndex|CrossTileSymbolLayerIndex|findMatches|handleWrapJump|removeStaleBuckets|pruneUnusedLayers|getScaledCoordinates) /],
  ["labels: shaping + layout (worker)", /^(performSymbolLayout|shapeText|addSymbols|addFeature\$?\d*|addSymbol|getGlyphQuads|determineLineBreaks|calculateGlyphDependencies|shapeLines|addTextVertices|addSymbolInstance|evaluateVariableOffset|getAnchors|processBidirectionalText|getDefaultHorizontalShaping|breakLines|justifyLine|createPlacedSymbol) .*maplibre-gl-worker/],
  // state → paint
  ["paint re-evaluation (state change)", /^(updatePaintArrays|updatePaintArray|updateStateDependentLayers|coalesceChanges|update|setFeatureState|updateFeatureState|initializeTileState|updatePaintBuffers|_setPaintValue|_setPaintValues) .*maplibre-gl-dev\.mjs/],
  ["paint arrays at tile build", /^(populatePaintArrays|populatePaintArray) /],
  ["expression evaluate", /^(evaluate|evaluateFeature|possiblyEvaluate|Ui\.register.*|eval|evaluateExpression|filter|globalStateRefs) /],
  // messages
  ["worker messages: serialize", /^(serialize|isArrayBuffer|isSerializeHandledByBuiltin|isImageBitmap|isRegistered|getClassRegistryKey|sendAsync|postMessage|_sendWorkerUpdate) /],
  ["worker messages: deserialize", /^(deserialize(\$\d)?|receive|processTask|completeTask|process|_invoke) /],
  // tile making
  ["geojson: index + cut (geojson-vt)", /^(loadAndProcessGeoJSON|loadData|_loadData|splitTile|getTile|createTile|convert|convertFeature|clip|clipPoints|clipLine|wrap|transformTile|geojsonvt|GeoJSONVT|addFeature|simplify|rewind|updateData|toUpdateable|applySourceDiff|_createGeoJSONIndex) .*maplibre-gl-worker/],
  ["geojson: encode tile to PBF (vt-pbf)", /^(writeMessage|writeRawMessage|writeVarint|writeFeature|writeLayer|writeTile|writeProperties|writeGeometry|writeValue|fromGeojsonVt|fromVectorTileJs|writeStringField|writeString|writeDoubleField|writePackedVarint|realloc|finish|writeBigVarint|writeSVarintField|writeVarintField|command|zigzag|writeUtf8) /],
  ["tile: decode PBF", /^(loadVectorTile|VectorTile|VectorTileLayer|VectorTileFeature|readFields|readFeature|readLayer|readTag|readValue|readVarint|loadGeometry|readString|readUtf8|feature|readMessage|readTile|readSVarint|readDouble|readPackedVarint|toGeoJSON|bbox) /],
  ["tile: bucketing + arrays", /^(parse|_parseWorkerTile|populate|addBucketFeature|addFeatures|emplaceBack|emplace|reserve|resize|_trim|trim|prepareSegment|loadGeometry|addLine|addCurrentVertex|addHalfVertex|FeatureIndex|insert|StructArray|recalculateLayers|_refreshViews|createBucket|addCircle|Struct|classifyRings|mergeLines|lineString|addLineVertex|_1|getTransferables) /],
  // gpu
  ["shader compile + link", /^(Program|getProgram|getProgramParameter|shaderSource|compileShader|linkProgram|getShaderParameter|createProgram|useProgram|getUniformLocation|getAttribLocation|getUniformBlockIndex|prelude|createShader|attachShader|getActiveUniform|getActiveUniformBlockName|getUniformIndices|getActiveUniforms|uniformBlockBinding|bindAttribLocation) /],
  ["buffer + texture upload", /^(upload|bufferData|bufferSubData|VertexBuffer|IndexBuffer|createVertexBuffer|createIndexBuffer|updateData|texImage2D|texSubImage2D|Texture|freeBufferAfterUpload|uploadIfNeeded|bind|enableAttributes|setVertexAttribPointers|vertexAttribPointer) /],
  ["draw: uniforms + draw calls", /^(render|renderLayer|draw\w*|drawElements|drawArrays|set|setUniforms|uniform\w+|setDefault|setDepthMode|setStencilMode|setColorMode|setCullFace|clear|clearStencil|_renderTileClippingMasks|stencilModeForClipping|bindVertexArray|setIndexBuffer|activeTexture|bindTexture|bindBuffer|bindBufferBase|getError|flush|opaquePassCutoff|translatePosMatrix|getProjectionData\w*|circleUniformValues|lineUniformValues|symbol\w*UniformValues|getPixelPosMatrix|bindFramebuffer|viewport) /],
  // per frame bookkeeping
  ["tiles: cover + source update", /^(coveringTiles|_updateRetainedTiles|_retainLoadedChildren|update|_updateSources|getRenderableIds|getVisibleCoordinates|_addTile|_loadTile|_tileLoaded|loadTile|loadVectorData|reloadTile|_reloadTile|getIds|releaseSymbolFadeTiles|isTileVisible|intersectsFrustum|Aabb|_updateCoveredAndRetainedTiles|calculateTileKey|OverscaledTileID|CanonicalTileID|getTileByID|_abortTile|_unloadTile|abortTile|removeTile) /],
  ["query (hover/click hit test)", /^(queryRenderedFeatures|queryRenderedFeatures\$\d|queryRenderedSymbols|query|loadMatchingFeature|queryIntersectsFeature|tilesIn|_queryRenderedFeatures|queryRadius|getFeatureState|mergeRenderedFeatureLayers|_hitTest|GeoJSONFeature|toJSON|polygonIntersectsBufferedPoint|queryIntersects|getStateOrSource|featureIntersectsQuery) /],
  ["style: restyle + diff + recalc", /^(setStyle|_diffStyle|diffStyle|diff|_updateLayer|setPaintProperty|setLayoutProperty|setFilter|recalculate|updateTransitions|_validate|validate\w*|createStyleLayer|setGlobalStateProperty|_applyGlobalStateChanges|addLayer|removeLayer|_load|_updateTilesForChangedImages|_serializeLayers|serializeLayers|createExpression|createPropertyExpression|parse|_parse|parseExpression|normalizePropertyExpression|setPaint\w*|_updateLayerCount|loadEmpty|_updateWorkerLayers|updateLayers|setLayers|deepEqual|clone|setState|_updateDiff|diffSources) .*maplibre-gl-dev\.mjs/],
  ["camera + transform", /^(jumpTo|panBy|panTo|easeTo|_calcMatrices|_constrain|apply|setCenter|setZoom|calculate\w*Matrix|recalculateZoomAndCenter|_fireMoveEvents|transformMat4(\$\d)?|invert(\$\d)?|multiply(\$\d)?|coveringZoomLevel|fire|getBounds|screenPointToLocation|locationToScreenPoint) .*maplibre-gl-dev\.mjs/],
  ["app + stagemap", /\/(packages|apps|experiments)\/(?!.*node_modules)/]
]
