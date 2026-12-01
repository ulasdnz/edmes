import mongoose, { type InferSchemaType, type Types } from 'mongoose'

const { Schema, model } = mongoose

/**
 * A pass over a closed period kept until a change drops it or its range moves on (closed-period
 * figures spec, sections 3 and 5). A cache of the calculation, not a record anyone edits: no audit
 * log, written with bulkWrite and deleteMany.
 */
const keptPassSchema = new Schema(
  {
    // The pass key of the monitoring read API spec, section 5
    key: { type: String, required: true },
    workCenterId: { type: Schema.Types.ObjectId, required: true },
    variant: { type: String, enum: ['full', 'production'], required: true },
    from: { type: Date, required: true },
    to: { type: Date, required: true },
    // The four parts as one JSON string; a read parses only the parts it asked for
    parts: { type: String, required: true },
    // The counter or speed tag the pass read
    tagIds: { type: [String], default: [] },
    // When its range can no longer ask for it. The service's clock decides, as it decides every
    // period: a read skips a pass past it, and every write deletes those (kept-passes.ts). Not a
    // TTL index, whose monitor would decide on the server's clock instead.
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true, strict: true },
)

keptPassSchema.index({ key: 1 }, { unique: true })
keptPassSchema.index({ workCenterId: 1, to: 1 })
keptPassSchema.index({ expiresAt: 1 })

keptPassSchema.set('toObject', {
  transform: (_doc: unknown, ret: Record<string, unknown>) => {
    delete ret.__v
    return ret
  },
})
keptPassSchema.set('toJSON', {
  transform: (_doc: unknown, ret: Record<string, unknown>) => {
    delete ret.__v
    return ret
  },
})

export type IKeptPass = InferSchemaType<typeof keptPassSchema> & {
  _id: Types.ObjectId
  createdAt: Date
  updatedAt: Date
}

export const KeptPass = model<IKeptPass>('KeptPass', keptPassSchema, 'kept_passes')
