// The GPU tab's column worker: builds the gpu layers' typed arrays off the main
// thread. It imports the model so the named derivation it reads (`stops.load`)
// is registered here too; a plan that names one this worker doesn't know fails
// and the page builds that layer on the main thread instead.
import { Gpu } from "@stagemap/style"
import "../examples/staged/model.ts"

Gpu.Worker.serve(self as unknown as Gpu.Worker.Scope)
