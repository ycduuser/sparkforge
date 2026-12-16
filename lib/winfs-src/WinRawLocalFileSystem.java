package org.sparkforge.fs;

import java.io.File;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.nio.file.DirectoryNotEmptyException;
import java.nio.file.FileVisitResult;
import java.nio.file.Files;
import java.nio.file.NoSuchFileException;
import java.nio.file.SimpleFileVisitor;
import java.nio.file.StandardCopyOption;
import java.nio.file.attribute.BasicFileAttributes;
import java.util.ArrayList;
import java.util.List;
import org.apache.hadoop.fs.FileAlreadyExistsException;
import org.apache.hadoop.fs.FileStatus;
import org.apache.hadoop.fs.ParentNotDirectoryException;
import org.apache.hadoop.fs.Path;
import org.apache.hadoop.fs.PathIsNotEmptyDirectoryException;
import org.apache.hadoop.fs.RawLocalFileSystem;
import org.apache.hadoop.fs.permission.FsPermission;

/**
 * Local file system for Spark on Windows without winutils.exe / hadoop.dll.
 *
 * Hadoop's RawLocalFileSystem calls native Windows code (NativeIO.Windows.access,
 * createDirectoryWithMode) or winutils.exe for permissions, directory listing and
 * recursive delete. Without hadoop.dll those calls fail with UnsatisfiedLinkError.
 * This class implements those operations with plain java.io / java.nio instead.
 * Reading and writing file contents still use Hadoop's own (pure Java) streams.
 */
public class WinRawLocalFileSystem extends RawLocalFileSystem {
  private static final FsPermission DIR_PERM = new FsPermission((short) 0755);
  private static final FsPermission FILE_PERM = new FsPermission((short) 0644);
  private static final String USER = System.getProperty("user.name", "user");

  // ---------------------------------------------------------------- status
  private FileStatus statusOf(File file, Path path) {
    boolean dir = file.isDirectory();
    long mtime = file.lastModified();
    return new FileStatus(dir ? 0L : file.length(), dir, 1, getDefaultBlockSize(path), mtime, mtime,
        dir ? DIR_PERM : FILE_PERM, USER, USER, null, path.makeQualified(getUri(), getWorkingDirectory()));
  }

  @Override
  public FileStatus getFileStatus(Path f) throws IOException {
    File file = pathToFile(f);
    if (!file.exists()) {
      throw new FileNotFoundException("File " + f + " does not exist");
    }
    return statusOf(file, f);
  }

  @Override
  public FileStatus getFileLinkStatus(Path f) throws IOException {
    return getFileStatus(f);
  }

  @Override
  public boolean exists(Path f) throws IOException {
    return pathToFile(f).exists();
  }

  @Override
  public FileStatus[] listStatus(Path f) throws IOException {
    File file = pathToFile(f);
    if (!file.exists()) {
      throw new FileNotFoundException("File " + f + " does not exist");
    }
    if (!file.isDirectory()) {
      return new FileStatus[] {statusOf(file, f)};
    }
    String[] names = file.list();
    if (names == null) {
      throw new IOException("Cannot list directory " + f + " (access denied or I/O error)");
    }
    List<FileStatus> out = new ArrayList<>(names.length);
    for (String name : names) {
      File child = new File(file, name);
      if (child.exists()) {  // skip entries deleted while listing
        out.add(statusOf(child, new Path(f, name)));
      }
    }
    return out.toArray(new FileStatus[0]);
  }

  // ---------------------------------------------------------------- directories
  @Override
  protected boolean mkOneDirWithMode(Path p, File p2f, FsPermission permission) throws IOException {
    return p2f.mkdir() || p2f.isDirectory();
  }

  @Override
  public boolean mkdirs(Path f, FsPermission permission) throws IOException {
    File dir = pathToFile(f);
    if (dir.isDirectory()) {
      return true;
    }
    File parent = dir.getParentFile();
    while (parent != null) {  // Hadoop semantics: a file in the way is an error
      if (parent.exists() && !parent.isDirectory()) {
        throw new ParentNotDirectoryException("Parent path is not a directory: " + parent);
      }
      parent = parent.getParentFile();
    }
    if (dir.exists()) {
      throw new FileAlreadyExistsException("Destination exists and is not a directory: " + dir);
    }
    return dir.mkdirs() || dir.isDirectory();
  }

  @Override
  public boolean mkdirs(Path f) throws IOException {
    return mkdirs(f, null);
  }

  // ---------------------------------------------------------------- delete / rename
  @Override
  public boolean delete(Path p, boolean recursive) throws IOException {
    File f = pathToFile(p);
    if (!f.exists()) {
      return false;
    }
    if (f.isFile()) {
      return f.delete();
    }
    String[] children = f.list();
    if (!recursive && children != null && children.length > 0) {
      throw new PathIsNotEmptyDirectoryException(p.toString());
    }
    deleteTree(f.toPath());
    return !f.exists();
  }

  private static void deleteTree(java.nio.file.Path root) throws IOException {
    Files.walkFileTree(root, new SimpleFileVisitor<java.nio.file.Path>() {
      @Override
      public FileVisitResult visitFile(java.nio.file.Path file, BasicFileAttributes attrs) throws IOException {
        deleteOne(file);
        return FileVisitResult.CONTINUE;
      }

      @Override
      public FileVisitResult postVisitDirectory(java.nio.file.Path dir, IOException exc) throws IOException {
        deleteOne(dir);
        return FileVisitResult.CONTINUE;
      }
    });
  }

  private static void deleteOne(java.nio.file.Path p) throws IOException {
    try {
      Files.delete(p);
    } catch (NoSuchFileException e) {
      // already gone
    } catch (IOException e) {
      File f = p.toFile();
      f.setWritable(true);  // read-only files cannot be deleted on Windows
      if (!f.delete() && f.exists()) {
        throw e;
      }
    }
  }

  @Override
  public boolean rename(Path src, Path dst) throws IOException {
    File s = pathToFile(src);
    File d = pathToFile(dst);
    if (!s.exists()) {
      return false;
    }
    if (s.renameTo(d)) {
      return true;
    }
    // Windows cannot rename onto an existing empty directory; Hadoop allows it.
    if (d.isDirectory()) {
      String[] kids = d.list();
      if (kids != null && kids.length == 0 && d.delete() && s.renameTo(d)) {
        return true;
      }
      return false;
    }
    try {
      Files.move(s.toPath(), d.toPath(), StandardCopyOption.REPLACE_EXISTING);
      return true;
    } catch (DirectoryNotEmptyException e) {
      return false;
    } catch (IOException e) {
      // Different volume or locked file: copy then delete.
      if (s.isDirectory()) {
        copyTree(s.toPath(), d.toPath());
        deleteTree(s.toPath());
      } else {
        Files.copy(s.toPath(), d.toPath(), StandardCopyOption.REPLACE_EXISTING);
        deleteOne(s.toPath());
      }
      return true;
    }
  }

  private static void copyTree(java.nio.file.Path from, java.nio.file.Path to) throws IOException {
    Files.walkFileTree(from, new SimpleFileVisitor<java.nio.file.Path>() {
      @Override
      public FileVisitResult preVisitDirectory(java.nio.file.Path dir, BasicFileAttributes attrs) throws IOException {
        Files.createDirectories(to.resolve(from.relativize(dir).toString()));
        return FileVisitResult.CONTINUE;
      }

      @Override
      public FileVisitResult visitFile(java.nio.file.Path file, BasicFileAttributes attrs) throws IOException {
        Files.copy(file, to.resolve(from.relativize(file).toString()), StandardCopyOption.REPLACE_EXISTING);
        return FileVisitResult.CONTINUE;
      }
    });
  }

  // ---------------------------------------------------------------- permissions
  @Override
  public void setPermission(Path p, FsPermission permission) throws IOException {
    // POSIX permissions are not applied on Windows local disks.
  }

  @Override
  public void setOwner(Path p, String username, String groupname) throws IOException {
    // Ownership is not applied on Windows local disks.
  }

  @Override
  public void setTimes(Path p, long mtime, long atime) throws IOException {
    File f = pathToFile(p);
    if (!f.exists()) {
      throw new FileNotFoundException("File " + p + " does not exist");
    }
    if (mtime >= 0) {
      f.setLastModified(mtime);
    }
  }

  @Override
  public boolean supportsSymlinks() {
    return false;
  }
}
