import { relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'
import { BaseSequencer, type TestSpecification } from 'vitest/node'
import { shardOf } from './test/shards.mts'

const root = fileURLToPath(new URL('.', import.meta.url))

/** Deals the files out by how long they take (test/shards.mts) when vitest runs with --shard. */
class TimedSequencer extends BaseSequencer {
  override async shard(specs: TestSpecification[]): Promise<TestSpecification[]> {
    const { shard } = this.ctx.config
    if (!shard) return specs
    const path = (spec: TestSpecification): string => relative(root, spec.moduleId).replaceAll('\\', '/')
    const mine = new Set(shardOf(specs.map(path), shard.index, shard.count))
    return specs.filter((spec) => mine.has(path(spec)))
  }
}

export default defineConfig({
  resolve: {
    alias: { '@shared': fileURLToPath(new URL('./src/shared', import.meta.url)) }
  },
  test: {
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    environment: 'node',
    sequence: { sequencer: TimedSequencer },
    // Gives every test file its own git config, so no unit test sees the real ~/.gitconfig.
    setupFiles: [fileURLToPath(new URL('./test/setup.ts', import.meta.url))]
  }
})
