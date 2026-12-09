// The Compare page's transit style, plus stop clusters made where the tiles are made.
// Labels are left out: they need glyphs from the network, and this page is about tiles.
import { Expr, Layer, Split, Style } from "@stagemap/style"
import { Cluster } from "@stagemap/tiles"
import { byZoom } from "../examples/staged/kit.ts"
import { stops } from "../examples/staged/model.ts"
import { transit } from "../examples/staged/style.ts"

/** Counted and summed per zoom by supercluster; typed fields like any source. */
export const clusters = Cluster.make(stops, "stop-clusters", {
  aggregates: { riders: "sum", capacity: "sum" },
  radius: 60,
  maxZoom: 13
})

const clusterDots = Style.make(
  Layer.circle("cluster-dots", clusters.source, (c) => ({
    radius: Expr.mul(byZoom(0.8, 1.6), Expr.add(6, Expr.sqrt(c.count))),
    // overloaded on average: riders over the cluster's total capacity
    color: Expr.when(Expr.gt(Expr.div(c.riders, c.capacity), 0.9), Expr.theme("warning"), Expr.theme("accent")),
    opacity: 0.85,
    strokeColor: Expr.theme("halo"),
    strokeWidth: 1.5
  }))
)

export const style = transit.pipe(Style.remove("stop-labels"), Style.concat(clusterDots))

/** Where styling runs: `client` keeps it all in the browser, `server` bakes what it can into tiles. */
export const onClient = Split.split(style, { placement: "client" })
export const onServer = Split.split(style, { placement: "server" })
