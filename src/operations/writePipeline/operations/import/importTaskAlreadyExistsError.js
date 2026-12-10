/**
 * Thrown by `ImportTaskWriter` when the insert of a Task was refused because a Task with the same
 * id already exists, which means another request created it first.
 */
class ImportTaskAlreadyExistsError extends Error {
    /**
     * @param {string} taskId
     */
    constructor ({ taskId }) {
        super(`An import Task with id "${taskId}" already exists`);
        this.name = 'ImportTaskAlreadyExistsError';
        /**
         * @type {string}
         */
        this.taskId = taskId;
    }
}

module.exports = {
    ImportTaskAlreadyExistsError
};
