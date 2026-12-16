// iOS ends the camera while the page is hidden and doesn't restart it: a stream whose video track ended sends black.
export const hasLiveVideo = (stream: MediaStream | null | undefined) => stream?.getVideoTracks?.()[0]?.readyState === "live";

const stopTracks = (stream: MediaStream | null) => stream?.getTracks().forEach((t) => t.stop());

export interface SharedCamera {
  /** A clone of the shared camera, which the session owns and stops. Opens the camera first if it isn't running. */
  get: () => Promise<MediaStream>;
  /** Stop the shared camera. A `get` still waiting for the camera then stops it and rejects. */
  release: () => void;
}

/**
 * One camera for a chain of sessions (auto-restart). Each session gets a clone and stops only that, so the device
 * stays open between sessions: no permission prompt and no camera warm-up on a restart.
 */
export function shareCamera(open: () => Promise<MediaStream>): SharedCamera {
  let camera: MediaStream | null = null;
  let released = false;

  return {
    get: async () => {
      if (camera && hasLiveVideo(camera))
        return camera.clone();

      stopTracks(camera);
      camera = null;
      const opened = await open();
      // Released while the permission prompt or the device was opening: nobody would stop it later.
      if (released) {
        stopTracks(opened);
        throw new Error("The camera was released before it opened.");
      }
      camera = opened;

      return opened.clone();
    },
    release: () => {
      released = true;
      stopTracks(camera);
      camera = null;
    },
  };
}
