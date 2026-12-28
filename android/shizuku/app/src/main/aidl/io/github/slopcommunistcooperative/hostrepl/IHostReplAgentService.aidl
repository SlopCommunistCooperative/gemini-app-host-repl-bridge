package io.github.slopcommunistcooperative.hostrepl;

interface IHostReplAgentService {
    // Reserved transaction code used by Shizuku to destroy a user service.
    void destroy() = 16777114;

    String start(String hubUrl, String nodeToken, String nodeId, String transport, boolean insecure) = 1;
    String stop() = 2;
    String status() = 3;
    String logs(int maxLines) = 4;
}
