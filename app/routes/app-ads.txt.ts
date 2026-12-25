import { createRoute } from 'honox/factory'

// Keep the retired path out of the catch-all owner route.
const handleAppAdsTxt = createRoute((c) => c.body(null, 410))

export default handleAppAdsTxt
export const GET = handleAppAdsTxt
