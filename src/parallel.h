// Bounded, synchronous work on independent slices of one frame. Every
// worker has returned before the FFI caller can reuse any of its buffers.
#pragma once
#include <stddef.h>
#ifndef _WIN32
#include <pthread.h>
#include <unistd.h>
#endif

enum { MAX_SLICES = 3 };

static int slice_count(int work, int grain) {
#ifndef _WIN32
  if (work >= grain) {
    long cpus = sysconf(_SC_NPROCESSORS_ONLN);
    int n = work >= 2 * grain ? MAX_SLICES : 2;
    if (cpus > 1) return cpus < n ? (int)cpus : n;
  }
#endif
  return 1;
}

static void run_slices(void *jobs, size_t stride, int count, void *(*run)(void *)) {
#ifndef _WIN32
  pthread_t threads[MAX_SLICES];
  int started[MAX_SLICES];
  for (int i = 1; i < count; i++) {
    void *job = (unsigned char *)jobs + i * stride;
    started[i] = pthread_create(threads + i, NULL, run, job) == 0;
    if (!started[i]) run(job);
  }
  run(jobs);
  for (int i = 1; i < count; i++)
    if (started[i]) pthread_join(threads[i], NULL);
#else
  run(jobs);
#endif
}
