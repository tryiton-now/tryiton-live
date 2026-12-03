import { connectDecart, type MediaConnector } from "./media";
import { connectVidu } from "./vidu";

/** Default connector: the one for the connection's provider. */
export const connectProvider: MediaConnector = (opts) => {
  if (opts.provider === "vidu")
    return connectVidu(opts);

  return connectDecart(opts);
};
