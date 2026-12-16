package org.sparkforge.fs;

import org.apache.hadoop.fs.LocalFileSystem;

/** Checksummed local file system (like Hadoop's LocalFileSystem) that does not need winutils. */
public class WinLocalFileSystem extends LocalFileSystem {
  public WinLocalFileSystem() {
    super(new WinRawLocalFileSystem());
  }
}
