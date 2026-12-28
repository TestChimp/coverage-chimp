/** Java needs the JaCoCo command line tool, which Coverage Chimp never downloads. */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface JavaCheck {
  jacocoVersion: string;
  /** Where the tool is looked for. */
  jacocoPath: string;
  /** There, and the file the TestChimp packages accept. */
  jacocoFound: boolean;
}

/** Undefined when nothing says the project has Java. */
export async function checkJava(root: string, wanted: boolean): Promise<JavaCheck | undefined> {
  if (!wanted && !['pom.xml', 'build.gradle', 'build.gradle.kts'].some((f) => fs.existsSync(path.join(root, f)))) {
    return undefined;
  }
  const { JACOCO_VERSION, JACOCO_CLI_SHA256 } = await import('@testchimp/code-coverage');
  const jar = path.join(os.homedir(), '.testchimp', 'tools', `jacococli-${JACOCO_VERSION}.jar`);
  let found = false;
  try {
    found = createHash('sha256').update(fs.readFileSync(jar)).digest('hex') === JACOCO_CLI_SHA256;
  } catch {
    // Not there.
  }
  return { jacocoVersion: JACOCO_VERSION, jacocoPath: jar, jacocoFound: found };
}
