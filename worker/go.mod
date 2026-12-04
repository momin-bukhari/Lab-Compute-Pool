// module labpool/worker defines the Go module for the worker agent and its mock API stub.
// Intended: module labpool/worker, go 1.25, standard library only (zero external
// dependencies) so the agent ships as one small static binary; go.sum stays empty
// until a dependency is deliberately introduced. Both cmd/worker and cmd/mockapi
// build from this single module.
module labpool/worker

go 1.25
